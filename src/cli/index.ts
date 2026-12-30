#!/usr/bin/env node
import { activateShell, registerShellHandlers, type ShellHandle } from "../shell/index.js";
import { activateAgent } from "../agent/index.js";
import { createCore } from "../core/index.js";
import { palette as p } from "../utils/palette.js";
import { modelDisplayName } from "../utils/model-label.js";
import { getSettings } from "../core/settings.js";
import { dispatchSubcommand } from "./subcommands.js";
import { anyProviderConfigured, KNOWN_PROVIDERS } from "./auth/keys.js";
import { clearOpost } from "../utils/tty.js";
import { parseArgs } from "./args.js";
import { resolveShellPath } from "./shell-detect.js";
import { captureShellEnvAsync, mergeShellEnv } from "./shell-env.js";
import { mountAgentModes, resolveAgentModes, resolveAgentPresets, resolveCompareSetting, SAFE_TRIGGERS } from "../shell/agent-modes.js";
import { registerKeySetup } from "../shell/key-setup.js";
import { registerShellCommands } from "../shell/shell-commands.js";
import { triggerColour } from "../shell/mode-style.js";
import { activateCommandSuggest } from "../extensions/command-suggest.js";
import { loadAllExtensions, requireBackends } from "./boot.js";
import { runHeadless } from "./headless.js";
import { parseRunArgs, runFile } from "./run.js";

declare module "../core/event-bus.js" {
  interface BusEvents {
    /** Startup banner collection (sync pipe). Extensions contribute
     *  labeled item lists; the CLI renders them between the product
     *  name and the help hint. */
    "banner:collect": {
      sections: Array<{ label: string; items: string[] }>;
      /** Name of the backend being launched. Extensions should gate
       *  per-backend sections on this rather than settings.defaultBackend. */
      activeBackend?: string;
    };
  }
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (await dispatchSubcommand(rawArgs)) return;

  const runArgs = rawArgs[0] === "run" ? parseRunArgs(rawArgs.slice(1)) : undefined;
  if (rawArgs[0] === "run" && !runArgs) {
    console.error("usage: agent-sh run <file> [--resume <run id>] [options] [--] [args...]\n       agent-sh run --status [run id]");
    process.exit(1);
  }
  const config = parseArgs(runArgs ? runArgs.cli : rawArgs);
  const headless = config.print !== undefined || runArgs !== undefined;

  // Headless runs spawn no shell, so they're safe inside an agent-sh session.
  if (process.env.AGENT_SH && !headless) {
    // --silent: refused all the same, only without a word (e.g. from config.fish).
    if (config.silent) process.exit(1);
    console.error("agent-sh: already running inside an agent-sh session (nested sessions are not supported).");
    console.error("  Leave it with `exit`, Ctrl-D or `agent-sh exit`, then start agent-sh again");
    console.error("  (that is also how changed settings.json, e.g. new agentModes, take effect).");
    process.exit(1);
  }

  process.on("SIGTTOU", () => {});
  process.on("SIGTTIN", () => {});

  // Capture user's full shell environment
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) baseEnv[k] = v;
  }

  const shellPath = resolveShellPath({
    configured: config.shell,
    explicit: config.shellExplicit,
    interactive: !headless,
  });
  try {
    const shellEnv = await captureShellEnvAsync(shellPath);
    if (Object.keys(shellEnv).length > 0) {
      Object.assign(baseEnv, mergeShellEnv(baseEnv, shellEnv));
      // Expose captured env vars to process.env so extensions can read them.
      // Only add vars not already present to avoid clobbering runtime state.
      for (const [k, v] of Object.entries(baseEnv)) {
        if (process.env[k] === undefined) {
          process.env[k] = v;
        }
      }
      if (process.env.DEBUG) {
        console.error('[agent-sh] Shell environment captured');
      }
    }
  } catch {
    // Ignore errors, we already have process.env as fallback
  }

  const selectedBackend = config.backend ?? getSettings().defaultBackend ?? "ash";
  const noModel = runArgs?.dryRun || runArgs?.help;
  if (selectedBackend === "ash" && !noModel && !config.apiKey && !config.provider && !anyProviderConfigured()) {
    const envVars = KNOWN_PROVIDERS
      .map((p) => p.envVar)
      .filter((v): v is string => Boolean(v))
      .join(" / ");
    console.error(
      "\nagent-sh: no LLM provider configured.\n\n" +
      "  Run `agent-sh auth login` to store an API key, or\n" +
      `  export ${envVars}, or\n` +
      "  run `agent-sh init` for a settings.json template.\n",
    );
    process.exit(1);
  }

  if (runArgs) await runFile(config, runArgs);
  if (headless) await runHeadless(config);

  // ── Core (frontend-agnostic) ──────────────────────────────────
  const core = createCore(config);
  const { bus } = core;

  let agentInfo: { name: string; version: string; model?: string; provider?: string; label?: string } | null = null;
  bus.on("agent:info", (info) => {
    agentInfo = info;
    // Redraw so a bridge's late agent:info (after session.create) reaches the prompt.
    bus.emit("config:changed", {});
  });

  // tui-renderer subscribes to ui:error inside activateShell, after backend
  // activation — pipe to stderr until the shell is up so boot failures surface.
  const bootUiError = (e: { message: string }) => {
    process.stderr.write(`agent-sh: ${e.message}\n`);
  };
  bus.on("ui:error", bootUiError);

  // ── Interactive frontend ──────────────────────────────────────
  if (process.env.DEBUG) {
    console.error('[agent-sh] Setting up interactive frontend...');
  }
  // Only when the title is agent-sh's: promptIndicator off leaves it to the shell.
  if (getSettings().promptIndicator !== false) process.stdout.write(`\x1b]0;ash\x07`);

  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;

  // Bound after activateShell — cleanup is wired into extCtx.quit before the
  // shell exists, so the closure captures the var by reference.
  let shell: ShellHandle | null = null;

  const cleanup = () => {
    core.kill();
    shell?.kill();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.exit(0);
  };

  const extCtx = core.extensionContext({ quit: cleanup });

  // Before loadExtensions: extensions look up shell handlers at activation.
  registerShellHandlers(extCtx);
  activateAgent(extCtx);

  // Load before spawning the shell so PS1 lands below the banner.
  const settings = getSettings();
  const agentModes = resolveAgentModes(settings);
  const agentPresets = resolveAgentPresets(settings);
  const compareSetting = resolveCompareSetting(settings);
  await loadAllExtensions(extCtx, config.extensions);
  // Every mode can stage commands: read-only can be switched on with ←, and
  // the terminal helper (history on) stages its commands at your prompt.
  activateCommandSuggest(extCtx);
  const backendNames = requireBackends(core, config.backend);

  if (settings.startupBanner !== false && !config.silent) {
    const termW = process.stdout.columns || 80;
    const bannerW = Math.min(termW, 60);

    const productName = `${p.accent}${p.bold}agent-sh${p.reset}`;

    const backendName = config.backend && backendNames.includes(config.backend)
      ? config.backend
      : settings.defaultBackend && backendNames.includes(settings.defaultBackend)
      ? settings.defaultBackend
      : backendNames[0]!;

    let sections = "";
    sections += `\n\n  ${p.muted}Backend:${p.reset} ${p.dim}${backendName}${p.reset}`;

    const extSections = bus.emitPipe("banner:collect", { sections: [], activeBackend: backendName }).sections;
    for (const sec of extSections) {
      sections += `\n\n  ${p.muted}${sec.label}:${p.reset}`;
      for (const item of sec.items) {
        sections += `\n    ${p.dim}${item}${p.reset}`;
      }
    }

    const used = agentModes.flatMap((mode) => [mode.trigger, ...mode.aliases]);
    // Each key in the colour its prompt icon has, so the colours are learnt here.
    const keys = (list: string[]): string => list.map((key) => `${triggerColour(key)}${key}`).join(" ");
    const triggers = keys(used.length > 0 ? used : [">"]);
    const hints = [
      `${p.muted}Type ${triggers}${p.muted} to ask AI · ${p.warning}>/help${p.muted} for commands · ${p.warning}exit${p.muted} leaves${p.reset}`,
      // The ← picker as pictograms: each extra ← reaches one more switch.
      [
        `${p.warning}← ↑↓${p.muted} thinking`,
        agentPresets.length > 0 ? `${p.warning}←← ↑↓${p.muted} preset` : `${p.warning}←← ↑↓${p.muted} model`,
        `${p.warning}←←← ↑↓${p.muted} rw→r→j→t`,
        `${p.warning}←←←← ↑↓${p.muted} history`,
        `${p.warning}←←←←←${p.muted} settings`,
        `${p.warning}⏎${p.muted} mode card`,
        `${p.warning}Esc${p.muted} undo`,
      ].join(`${p.muted} · `) + p.reset,
    ];
    // The safe keys still free for agentModes (see SAFE_TRIGGERS for why
    // the others are refused).
    const free = SAFE_TRIGGERS.filter((key) => !used.includes(key));
    if (free.length > 0) {
      hints.push(`${p.muted}Free keys: ${keys(free)}${p.muted} · ${p.warning}>/settings keys${p.muted} sets one up${p.reset}`);
    }
    const borderLine = `${p.muted}${"─".repeat(bannerW)}${p.reset}`;

    process.stdout.write(
      "\n" + borderLine + "\n" +
      "  " + productName +
      sections + "\n" +
      "\n" + hints.map((line) => `  ${line}\n`).join("") +
      borderLine + "\n\n",
    );
  }

  await core.activateBackend(config.backend);
  // Note: the rolling-history built-in (persistent turn store,
  // conversation_recall, compaction strategy) ships dormant — this CLI
  // deliberately does not activate it. See docs/context-management.md
  // before wiring it back in.

  // 100ms sidesteps macOS SIGTTOU during fg-pgrp handoff.
  await new Promise(resolve => setTimeout(resolve, 100));
  shell = activateShell(extCtx, {
    cols,
    rows,
    shellPath,
    cwd: process.cwd(),
    onShowAgentInfo: () => {
      if (agentInfo) {
        const model = modelDisplayName(agentInfo.model, agentInfo.provider, agentInfo.name, getSettings().modelLabels, agentInfo.label);
        return { info: `${p.dim}${agentInfo.name}${model ? ` (${model})` : ""}${p.reset}` };
      }
      return { info: "" };
    },
  });
  bus.off("ui:error", bootUiError);

  // Registered again whenever /settings keys changes a key, from the settings then.
  const modeSettings = () => core.settings.get();
  const mountedModes = mountAgentModes(bus, modeSettings, {
    call: extCtx.call,
    initialIdentity: agentInfo,
    modelLabels: () => modeSettings().modelLabels,
  }, { modes: agentModes, presets: agentPresets, compare: compareSetting });
  // /settings keys sets up those keys: backend, model, access … saved and live.
  registerKeySetup({
    bus,
    call: extCtx.call,
    define: extCtx.define,
    settings: core.settings,
    modes: mountedModes,
    modelLabels: () => modeSettings().modelLabels,
  });
  registerShellCommands({ bus, call: extCtx.call, settings: core.settings });

  // ── Terminal lifecycle ────────────────────────────────────────
  process.on("SIGTERM", cleanup);
  process.on("SIGHUP", cleanup);

  process.on("SIGTSTP", () => {
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore
      }
    }
    process.kill(process.pid!, "SIGSTOP");
  });

  process.on("SIGCONT", () => {
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(true);
        clearOpost();
      } catch {
        // May fail if stdin is not a TTY
      }
    }
  });

  // resize forwarding is set up inside activateShell; nothing to wire here.

  shell!.onExit((e) => {
    core.kill();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.exit(e.exitCode);
  });

  if (process.env.DEBUG) {
    console.error('[agent-sh] Resuming stdin...');
  }
  process.stdin.resume();

  if (process.stdin.isTTY) {
    if (process.env.DEBUG) {
      console.error('[agent-sh] Setting raw mode...');
    }
    setImmediate(() => {
      try {
        process.stdin.setRawMode(true);
        if (process.env.DEBUG) {
          console.error('[agent-sh] Raw mode enabled');
        }
      } catch (err) {
        if (process.env.DEBUG) {
          console.error(`[agent-sh] Failed to set raw mode: ${err}`);
        }
      }
    });
  }
  if (process.env.DEBUG) {
    console.error('[agent-sh] Startup complete');
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
