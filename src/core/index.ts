/**
 * Core kernel — EventBus + HandlerRegistry + backend registry. Knows
 * nothing about LLMs, tools, or specific backends; backends (ash,
 * claude-code-bridge, ...) register through `agent:register-backend`
 * and core dispatches to whichever is configured as default.
 */
import { EventBus, type BackendRegistration } from "./event-bus.js";
// Side-effect imports so downstream tsc sees module-augmented BusEvents.
import "../shell/events.js";
import "../agent/events.js";
import "../extensions/slash-commands/events.js";
import type { CommandOption } from "../extensions/slash-commands/events.js";
import type { AppConfig, ExtensionContext } from "../shell/host-types.js";
import * as settingsMod from "./settings.js";
import { HandlerRegistry } from "../utils/handler-registry.js";
import { computeDiff } from "../utils/diff.js";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR } from "./settings.js";

export { EventBus } from "./event-bus.js";
export type { BusEvents, ContentBlock, BackendRegistration, BackendThinking, RunConfig } from "./event-bus.js";
export type { CoreContext, CoreConfig } from "./types.js";
export { createSettingsService, globalSettingsService } from "./settings.js";
export type { SettingsService, Settings, SettingSource } from "./settings.js";
export type { AgentContext, AgentConfig, AgentSurface, AgentConfigSurface, Model, LlmInterface, LlmMessage, LlmSession } from "../agent/host-types.js";
export type { ShellContext, ShellConfig, ShellSurface, ShellConfigSurface, ExtensionContext, RemoteSession, RemoteSessionOptions, RenderSurface, InputModeConfig, TerminalSession, BlockTransformOptions, FencedBlockTransformOptions, AppConfig } from "../shell/host-types.js";
export { palette, setPalette, resetPalette } from "../utils/palette.js";
export type { ColorPalette } from "../utils/palette.js";
export type { AgentBackend, ToolDefinition, ImageContent } from "../agent/types.js";
export { runSubagent, type SubagentOptions, type SubagentMessage } from "../agent/subagent.js";
export { LlmClient } from "../agent/llm-client.js";
export type { NuclearEntry } from "../agent/nuclear-form.js";
export { compileSearchRegex, matchEntry, formatNuclearLine } from "../agent/nuclear-form.js";

export interface AgentShellCore {
  bus: EventBus;
  handlers: HandlerRegistry;
  /** Settings selected for this core, also available through `config:settings`. */
  settings: settingsMod.SettingsService;
  /** Unique id for this agent process; used for shell-marker tagging and lineage tracking. */
  instanceId: string;
  /** Activates a registered backend by name (or persisted default / first registered). */
  activateBackend(override?: string): Promise<void>;
  extensionContext(opts: { quit: () => void }): ExtensionContext;
  kill(): void;
}

export function createCore(config: AppConfig): AgentShellCore {
  const bus = new EventBus();
  const handlers = new HandlerRegistry();
  const settings = config.settingsService ?? config.settings ?? settingsMod.globalSettingsService;
  // 3 bytes = 6 hex chars; legacy content may have 16-char iids so parsers
  // should accept ≥6 hex chars.
  const instanceId = crypto.randomBytes(3).toString("hex");
  bus.setSource(instanceId);

  // Surface faults on ui:error; `surfacing` stops a faulting renderer from looping.
  let surfacing = false;
  bus.setErrorReporter(({ phase, event, err }) => {
    const detail = err instanceof Error ? err.message : String(err);
    if (process.env.DEBUG) {
      const full = err instanceof Error ? (err.stack ?? err.message) : detail;
      process.stderr.write(`[event-bus] ${phase} fault on "${event}": ${full}\n`);
    }
    if (surfacing) return;
    surfacing = true;
    try {
      bus.emit("ui:error", { message: `Handler error on "${event}": ${detail}` });
    } finally {
      surfacing = false;
    }
  });

  handlers.define("config:get-app-config", () => config);
  handlers.define("config:settings", () => settings);
  handlers.define("cwd", () => process.cwd());
  // Lets extensions without their own copy of agent-sh show diffs.
  handlers.define("diff:compute", (oldText: string | null, newText: string) => computeDiff(oldText, newText));

  // Empty defaults so advisors can wrap these regardless of load order;
  // system-prompt:frontend is where the active frontend describes its surface.
  handlers.define("dynamic-context:build", () => "");
  handlers.define("query-context:build", () => "");
  handlers.define("system-prompt:frontend", () => "");

  const backends = new Map<string, BackendRegistration>();
  let activeBackendName: string | null = null;

  bus.on("agent:register-backend", (backend) => {
    backends.set(backend.name, backend);
  });

  bus.onPipe("config:get-backends", () => ({
    names: [...backends.keys()],
    active: activeBackendName,
  }));

  /** Make `name` the active backend. When it cannot start, the one before it
   *  takes over again, and the error goes on to the caller. */
  const activateByName = async (name: string): Promise<boolean> => {
    const backend = backends.get(name);
    if (!backend) {
      bus.emit("ui:error", { message: `Unknown backend: ${name}` });
      return false;
    }
    const before = activeBackendName === name ? null : activeBackendName;
    if (before) backends.get(before)?.kill();
    activeBackendName = name;
    try {
      await backend.start?.();
    } catch (err) {
      // Another switch meanwhile has stopped this backend already.
      if (activeBackendName === name) await goBackTo(before, backend);
      throw err;
    }
    return true;
  };

  /** Stop a backend that failed to start (it may have wired its listeners
   *  before it failed), and start the one before it again. */
  const goBackTo = async (before: string | null, failed: BackendRegistration): Promise<void> => {
    try { failed.kill(); } catch { /* it never ran */ }
    activeBackendName = before;
    if (!before) return;
    try {
      await backends.get(before)?.start?.();
    } catch (err) {
      if (activeBackendName === before) activeBackendName = null;
      bus.emit("ui:error", { message: `Backend ${before} failed to start again: ${err instanceof Error ? err.message : String(err)}` });
    }
  };

  /** Switch the active backend; resolves once it has started. Persisting is
   *  the /backend command's business — agent-mode presets switch per query. */
  const switchBackend = async (name: string, persist = true): Promise<boolean> => {
    // Re-starting the active backend would wire its listeners a second time.
    if (name !== activeBackendName) {
      let ok: boolean;
      try {
        ok = await activateByName(name);
      } catch (err) {
        bus.emit("ui:error", {
          message: `Backend ${name} failed to start: ${err instanceof Error ? err.message : String(err)} ` +
            `(${activeBackendName ? `still on ${activeBackendName}` : "no backend is active"})`,
        });
        if (persist) bus.emit("config:switch-backend-failed", { name });
        bus.emit("config:changed", {});
        return false;
      }
      if (!ok) {
        if (persist) bus.emit("config:switch-backend-failed", { name });
        return false;
      }
    }
    if (persist) {
      const saved = settings.update({ defaultBackend: name }) !== false;
      bus.emit("ui:info", { message: `Backend: ${name} (${saved ? "saved as default" : "this session only; settings not saved"})` });
    }
    bus.emit("config:changed", {});
    return true;
  };

  bus.on("config:switch-backend", ({ name, persist }) => {
    void switchBackend(name, persist !== false);
  });

  handlers.define("backend:activate", (name: string, opts?: { persist?: boolean }) =>
    switchBackend(name, opts?.persist !== false));
  handlers.define("backend:active", () => {
    if (!activeBackendName) return null;
    return {
      name: activeBackendName,
      capabilities: backends.get(activeBackendName)?.capabilities ?? {},
    };
  });
  handlers.define("backend:names", () => [...backends.keys()]);
  /** What a backend enforces (readOnly, terminalOnly, systemPrompt), also
   *  while another backend is active; null for an unknown backend. */
  handlers.define("backend:capabilities", (name: string) => {
    const backend = backends.get(name);
    return backend ? (backend.capabilities ?? {}) : null;
  });
  /** A backend's model list, also while another backend is active. */
  handlers.define("backend:models", (name: string) => {
    try {
      const listed = backends.get(name)?.models?.();
      return Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
  });
  /** A backend's agent list, also while another backend is active. */
  handlers.define("backend:agents", (name: string) => {
    try {
      const listed = backends.get(name)?.agents?.();
      return Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
  });
  /** A backend's thinking level, also while another backend is active. */
  handlers.define("backend:thinking", (name: string) => {
    const backend = backends.get(name);
    if (!backend?.thinking) return null;
    try {
      const info = backend.thinking();
      return info ? { ...info, perQuery: backend.thinkingPerQuery === true } : null;
    } catch {
      return null;
    }
  });

  bus.on("config:list-backends", () => {
    const list = [...backends.keys()]
      .map((n) => n === activeBackendName ? `${n} (active)` : n)
      .join(", ");
    bus.emit("ui:info", { message: `Backends: ${list || "(none registered)"}` });
  });

  return {
    bus,
    handlers,
    settings,
    instanceId,

    async activateBackend(override?: string) {
      if (backends.size === 0) {
        bus.emit("ui:info", { message: "No agent backend registered." });
        return;
      }
      const preferred = override ?? settings.get().defaultBackend;
      const name = preferred && backends.has(preferred)
        ? preferred
        : backends.keys().next().value!;
      await activateByName(name);
    },

    extensionContext(opts) {
      const ctx = {
        bus,
        instanceId,
        quit: opts.quit,
        define: (name: string, fn: (...args: any[]) => any) => handlers.define(name, fn),
        advise: (name: string, wrapper: (next: (...args: any[]) => any, ...args: any[]) => any) => handlers.advise(name, wrapper),
        call: (name: string, ...args: any[]) => handlers.call(name, ...args),
        list: () => handlers.list(),
        hasBase: (name: string) => handlers.hasBase(name),
        onDispose: () => {},
        getExtensionSettings: <T extends Record<string, unknown>>(namespace: string, defaults: T) =>
          settings.getExtensionSettings(namespace, defaults),
        getStoragePath: (namespace: string) => {
          const dir = path.join(CONFIG_DIR, namespace);
          fs.mkdirSync(dir, { recursive: true });
          return dir;
        },
        registerCommand: (
          name: string,
          description: string,
          handler: (args: string) => Promise<void> | void,
          opts?: { options?: () => CommandOption[] },
        ) => bus.emit("command:register", { name, description, handler, options: opts?.options }),
        adviseCommand: (name: string, advisor: (next: (args: string) => Promise<void> | void, args: string) => Promise<void> | void) => {
          const key = name.startsWith("/") ? name : `/${name}`;
          return handlers.advise(`command:${key}`, advisor as Parameters<typeof handlers.advise>[1]);
        },
      } as unknown as ExtensionContext;
      return ctx;
    },

    kill() {
      if (activeBackendName) {
        backends.get(activeBackendName)?.kill();
        activeBackendName = null;
      }
    },
  };
}
