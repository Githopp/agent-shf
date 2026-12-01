/**
 * Slash commands extension.
 *
 * Registers built-in slash commands on the event bus:
 * - Listens for "command:register" to accept commands from extensions
 * - Responds to "autocomplete:request" pipe for /-prefixed completions
 * - Handles "command:execute" events and dispatches to matching handler
 * - Uses "ui:info"/"ui:error" for user feedback (no direct TUI dependency)
 *
 * Argument completion is composable: any extension can onPipe("autocomplete:request")
 * and check payload.command / payload.commandArgs to add completions for any command.
 */
import "./events.js";
import type { CommandOption } from "./events.js";
import { palette as p } from "../../utils/palette.js";
import type { ExtensionContext } from "../../shell/host-types.js";
import { discoverSkills, loadSkillContent, type Skill } from "../../agent/skills.js";
import { reloadExtensions } from "../../core/extension-loader.js";

interface SlashCommand {
  name: string;
  description: string;
  handler: (args: string) => Promise<void> | void;
  /** The argument's choices: a bare run opens a menu over them. */
  options?: () => CommandOption[];
}

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const commands = new Map<string, SlashCommand>();

  const register = (cmd: SlashCommand) => {
    const name = cmd.name.startsWith("/") ? cmd.name : `/${cmd.name}`;
    if (commands.has(name)) {
      throw new Error(`Command "${name}" already registered. Use ctx.adviseCommand() to wrap it.`);
    }
    commands.set(name, { ...cmd, name });
    ctx.define(`command:${name}`, cmd.handler);
  };

  // ── Built-in commands ─────────────────────────────────────────

  register({
    name: "/help",
    description: "Show available commands",
    handler: () => {
      const maxLen = Math.max(...[...commands.values()].map(c => c.name.length));
      const pad = maxLen + 2;
      const lines = [...commands.values()].map(
        (c) => `  ${p.accent}${c.name.padEnd(pad)}${p.reset} ${c.description}`
      );
      bus.emit("ui:info", { message: "Available commands:\n" + lines.join("\n") });
    },
  });

  for (const name of ["/exit", "/quit"]) {
    register({
      name,
      description: "Leave agent-sh (same as typing exit at the shell prompt)",
      handler: () => { ctx.quit(); },
    });
  }

  register({
    name: "/model",
    description: "Pick a model, or switch to a specific one",
    options: () => {
      const { models, active } = bus.emitPipe("config:get-models", { models: [], active: null });
      const counts = new Map<string, number>();
      for (const m of models) counts.set(m.id, (counts.get(m.id) ?? 0) + 1);
      return models.map((m) => ({
        // An id several providers serve is only unambiguous with its provider.
        value: (counts.get(m.id) ?? 0) > 1 ? `${m.id}@${m.provider}` : m.id,
        label: m.id,
        description: `[${m.provider}]`,
        active: !!active && m.id === active.id && m.provider === active.provider,
      }));
    },
    handler: (args) => {
      const name = args.trim();
      const { models, active } = bus.emitPipe("config:get-models", { models: [], active: null });
      if (!name) {
        const label = active ? `${active.id} [${active.provider}]` : "none";
        bus.emit("ui:info", { message: `Model: ${label}` });
        return;
      }
      const atIdx = name.lastIndexOf("@");
      const id = atIdx > 0 ? name.slice(0, atIdx) : name;
      const providerHint = atIdx > 0 ? name.slice(atIdx + 1) : undefined;
      const found = models.find((m) => m.id === id && (!providerHint || m.provider === providerHint));
      if (!found) {
        bus.emit("ui:error", { message: `Unknown model: ${name}` });
        return;
      }
      bus.emit("config:switch-model", { id: found.id, provider: found.provider });
    },
  });

  register({
    name: "/thinking",
    description: "Set thinking/reasoning effort level",
    options: () => {
      const { level, levels } = bus.emitPipe("config:get-thinking", { level: "off", levels: [], supported: true });
      return levels.map((l) => ({ value: l, active: l === level }));
    },
    handler: (args) => {
      const level = args.trim();
      if (!level) {
        const { level: current, levels, supported } = bus.emitPipe("config:get-thinking", { level: "off", levels: [], supported: true });
        const status = supported ? current : `${current} (not supported by current model)`;
        bus.emit("ui:info", { message: `Thinking: ${status} (options: ${levels.join(", ")})` });
      } else {
        bus.emit("config:set-thinking", { level });
      }
    },
  });

  register({
    name: "/backend",
    description: "Pick or switch agent backend",
    options: () => {
      const { names, active } = bus.emitPipe("config:get-backends", { names: [], active: null });
      return names.map((n) => ({ value: n, active: n === active }));
    },
    handler: (args) => {
      const name = args.trim();
      if (!name) {
        bus.emit("config:list-backends", {});
      } else {
        bus.emit("config:switch-backend", { name });
      }
    },
  });

  register({
    name: "/reload",
    description: "Reload user extensions from ~/.agent-sh/extensions/",
    handler: async () => {
      const names = await reloadExtensions(ctx);
      if (names.length > 0) {
        bus.emit("ui:info", { message: `Reloaded: ${names.join(", ")}` });
      } else {
        bus.emit("ui:info", { message: "No extensions to reload." });
      }
    },
  });

  // Handler form so extensions can trigger reload programmatically
  // (e.g. an ash-callable reload_extensions tool in superash).
  ctx.define("extensions:reload", async () => {
    return await reloadExtensions(ctx);
  });

  // ── Extension registration ────────────────────────────────────

  bus.on("command:register", (cmd) => {
    register(cmd);
  });

  bus.on("command:unregister", ({ name }) => {
    const key = name.startsWith("/") ? name : `/${name}`;
    commands.delete(key);
    // Handler entry retained so external advisors survive a reload of the owner.
  });

  // ── Skill commands (/skill:<name>) ────────────────────────────

  const getSkills = (): Skill[] => {
    const cwd = (ctx.call("cwd") as string) ?? process.cwd();
    return discoverSkills(cwd);
  };

  const handleSkillCommand = (skillName: string, args: string) => {
    const skills = getSkills();
    const skill = skills.find(s => s.name === skillName);
    if (!skill) {
      bus.emit("ui:error", { message: `Unknown skill: ${skillName}` });
      return;
    }

    const content = loadSkillContent(skill);
    if (!content) {
      bus.emit("ui:error", { message: `Failed to load skill: ${skillName}` });
      return;
    }

    const query = args.trim()
      ? `${content}\n\n${args.trim()}`
      : content;
    bus.emit("agent:submit", { query });
  };

  // ── Autocomplete: command names ───────────────────────────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (!payload.buffer.startsWith("/")) return payload;
    // Argument completion is handled by separate pipe handlers below
    if (payload.command) return payload;

    const prefix = payload.buffer.toLowerCase();
    const matching = [...commands.values()]
      .filter((c) => c.name.toLowerCase().startsWith(prefix))
      .map((c) => ({ name: c.name, description: c.description }));

    // Skill commands
    if (prefix.startsWith("/skill:") || "/skill:".startsWith(prefix)) {
      const skills = getSkills();
      for (const skill of skills) {
        const name = `/skill:${skill.name}`;
        if (name.toLowerCase().startsWith(prefix)) {
          matching.push({ name, description: skill.description });
        }
      }
    }

    if (matching.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...matching] };
  });

  // ── Autocomplete: arguments of commands with options ──────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (!payload.command) return payload;
    const cmd = commands.get(payload.command);
    if (!cmd?.options) return payload;
    const partial = (payload.commandArgs ?? "").toLowerCase();
    const items = cmd.options()
      .filter((o) => o.value.toLowerCase().includes(partial) || (o.label ?? "").toLowerCase().includes(partial))
      .slice(0, 200)
      .map((o) => ({
        name: `${cmd.name} ${o.value}`,
        description: [o.description, o.active ? "(active)" : ""].filter(Boolean).join(" "),
        active: o.active,
      }));
    if (items.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...items] };
  });

  // ── Dispatch ──────────────────────────────────────────────────

  const reportError = (err: unknown): void => {
    bus.emit("ui:error", { message: err instanceof Error ? err.message : String(err) });
  };

  const runCommand = (name: string, args: string): void => {
    try {
      const result = ctx.call(`command:${name}`, args);
      if (result instanceof Promise) result.catch(reportError);
    } catch (err) {
      reportError(err);
    }
  };

  const pickAndRun = async (cmd: SlashCommand, options: CommandOption[]): Promise<void> => {
    try {
      const picked = await (ctx.call("ui:select", {
        title: `${cmd.name} — ${cmd.description} · ↑↓ move · enter: select · esc: cancel`,
        items: options.map((o) => ({
          value: o.value,
          label: o.label ?? o.value,
          description: [o.description, o.active ? "(active)" : ""].filter(Boolean).join(" ") || undefined,
        })),
        selected: options.find((o) => o.active)?.value,
      }) as Promise<string | undefined>);
      if (picked !== undefined) runCommand(cmd.name, picked);
    } catch (err) {
      reportError(err);
    }
  };

  bus.on("command:execute", (e) => {
    if (e.name.startsWith("/skill:")) {
      const skillName = e.name.slice("/skill:".length);
      handleSkillCommand(skillName, e.args);
      return;
    }

    const cmd = commands.get(e.name);
    if (cmd) {
      // Bare, with choices, and a frontend that can show a menu (ashi's
      // ui:select): pick the argument there. The shell frontend opens its
      // menu before submitting, so a bare command only reaches here from
      // frontends without one — then the handler shows the current state.
      const options = !e.args.trim() && cmd.options && ctx.list().includes("ui:select") ? cmd.options() : [];
      if (options.length > 0) {
        void pickAndRun(cmd, options);
        return;
      }
      runCommand(cmd.name, e.args);
    } else {
      bus.emit("ui:info", {
        message: `Unknown command: ${e.name}. Type /help for available commands.`,
      });
    }
  });
}
