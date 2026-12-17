/**
 * Slash commands extension.
 *
 * Registers built-in slash commands on the event bus:
 * - Listens for "command:register" to accept commands from extensions
 * - Responds to "autocomplete:request" pipe for /-prefixed completions
 * - Handles "command:execute" events and dispatches to matching handler
 * - Uses "ui:info"/"ui:error" for user feedback (no direct TUI dependency)
 * - Owns /settings: a menu over the sections extensions add with
 *   "settings:register-section" (keys, backend, theme, output …)
 *
 * Argument completion is composable: any extension can onPipe("autocomplete:request")
 * and check payload.command / payload.commandArgs to add completions for any command.
 */
import "./events.js";
import type { CommandOption, SettingsSection } from "./events.js";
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
  /** Choices one word at a time; see command:register. */
  menu?: (words: string[]) => CommandOption[];
}

/** The complete words of a command's arguments ("? access r" → three). */
function argWords(args: string): string[] {
  return args.split(/\s+/).filter(Boolean);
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
    if (cmd.menu) ctx.define(`command-menu:${name}`, cmd.menu);
  };

  /** The choices for the word after `words`: the command's menu (as
   *  advised), else its options for the first word. */
  const choicesFor = (cmd: SlashCommand, words: string[]): { options: CommandOption[]; menu: boolean } => {
    const menuName = `command-menu:${cmd.name}`;
    if (ctx.list().includes(menuName)) {
      const listed = ctx.call(menuName, words);
      return { options: Array.isArray(listed) ? listed as CommandOption[] : [], menu: true };
    }
    return { options: cmd.options && words.length === 0 ? cmd.options() : [], menu: false };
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
    description: "Switch your backend; in the shell, set up each key's backend, model and access",
    // A menu, so a frontend can add levels to it (the shell: its keys).
    menu: (words) => {
      if (words.length > 0) return [];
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

  // ── /settings: one menu over every section ────────────────────

  const sections = new Map<string, SettingsSection>();

  /** The sections in their order (lowest first; ties as registered). */
  const sectionList = (): SettingsSection[] =>
    [...sections.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  bus.on("settings:register-section", (section) => {
    sections.set(section.name, section);
  });
  bus.on("settings:unregister-section", ({ name }) => {
    sections.delete(name);
  });

  /** A section's own line, or why it has none (a description that throws
   *  must not take the whole menu with it). */
  const describeSection = (section: SettingsSection): string => {
    try {
      return section.description();
    } catch (err) {
      return `(${err instanceof Error ? err.message : String(err)})`;
    }
  };

  register({
    name: "/settings",
    description: "Set agent-sh up from menus: the keys, your backend, the theme, the output … saved to settings.json",
    menu: (words) => {
      if (words.length === 0) {
        return sectionList().map((section) => ({ value: section.name, description: describeSection(section) }));
      }
      const [name, ...rest] = words;
      return sections.get(name!)?.menu(rest) ?? [];
    },
    handler: (args) => {
      const words = argWords(args);
      if (words.length === 0) {
        const list = sectionList();
        const pad = Math.max(0, ...list.map((section) => section.name.length)) + 1;
        bus.emit("ui:info", {
          message: ["Settings:", ...list.map((section) =>
            `  ${p.accent}${section.name.padEnd(pad)}${p.reset} ${describeSection(section)}`)].join("\n"),
        });
        return;
      }
      const section = sections.get(words[0]!);
      if (!section) {
        bus.emit("ui:error", {
          message: `/settings: no section "${words[0]}" (sections: ${sectionList().map((s) => s.name).join(", ")})`,
        });
        return;
      }
      // The rest exactly as typed: a label or a prompt keeps its spaces.
      return section.handler(args.trim().slice(words[0]!.length).trim());
    },
  });

  /** Your backend: the one you chose. A frontend with keys that switch
   *  backends per query (the shell) says which one that is (backend:home);
   *  elsewhere it is the active one. */
  const yourBackend = (): { names: string[]; yours: string | null } => {
    const { names, active } = bus.emitPipe("config:get-backends", { names: [], active: null });
    const home = ctx.list().includes("backend:home") ? ctx.call("backend:home") as string | null : null;
    return { names, yours: home ?? active };
  };

  bus.emit("settings:register-section", {
    name: "backend",
    order: 20,
    description: () => {
      const { names, yours } = yourBackend();
      const keys = ctx.list().includes("backend:home") ? "; a key without a backend of its own asks it" : "";
      return `${yours ?? "none yet"} — your backend${keys} (installed: ${names.join(", ") || "none"})`;
    },
    menu: (words) => {
      if (words.length > 0) return [];
      const { names, yours } = yourBackend();
      return names.map((n) => ({ value: n, active: n === yours }));
    },
    handler: (args) => {
      const name = args.trim();
      if (!name) {
        const { names, yours } = yourBackend();
        bus.emit("ui:info", { message: `Your backend: ${yours ?? "none yet"} (installed: ${names.join(", ") || "none"})` });
        return;
      }
      bus.emit("config:switch-backend", { name });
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
    if (!cmd || (!cmd.options && !ctx.list().includes(`command-menu:${cmd.name}`))) return payload;
    // The words before the last space are chosen; the rest filters.
    const args = payload.commandArgs ?? "";
    const cut = args.lastIndexOf(" ");
    const words = cut === -1 ? [] : argWords(args.slice(0, cut));
    const partial = args.slice(cut + 1).toLowerCase();
    const { options, menu } = choicesFor(cmd, words);
    const items = options
      .filter((o) => o.value.toLowerCase().includes(partial) || (o.label ?? "").toLowerCase().includes(partial))
      .slice(0, 200)
      .map((o) => ({
        name: [cmd.name, ...words, o.value].join(" "),
        description: [o.description, o.active ? "(active)" : ""].filter(Boolean).join(" "),
        active: o.active,
        ...(menu ? { menu: true } : {}),
        ...(o.edit ? { edit: true } : {}),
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

  /** Pick the words one menu at a time; run once a pick has no choices after it. */
  const pickAndRun = async (cmd: SlashCommand, given: string[]): Promise<void> => {
    try {
      const words = [...given];
      for (;;) {
        // A frontend with only a select cannot type the rest of an edit pick.
        const options = choicesFor(cmd, words).options.filter((o) => !o.edit);
        if (options.length === 0) break;
        const picked = await (ctx.call("ui:select", {
          title: `${[cmd.name, ...words].join(" ")} — ${cmd.description} · ↑↓ move · enter: select · esc: cancel`,
          items: options.map((o) => ({
            value: o.value,
            label: o.label ?? o.value,
            description: [o.description, o.active ? "(active)" : ""].filter(Boolean).join(" ") || undefined,
          })),
          selected: options.find((o) => o.active)?.value,
        }) as Promise<string | undefined>);
        if (picked === undefined) return;
        words.push(picked);
      }
      runCommand(cmd.name, words.join(" "));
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
      // With choices still to make (bare, or a menu's words so far) and a
      // frontend that can show a menu (ashi's ui:select): pick them there.
      // The shell frontend opens its menus before submitting, so such a
      // command only reaches here from frontends without one — then the
      // handler shows the current state.
      const words = argWords(e.args);
      if (ctx.list().includes("ui:select") && choicesFor(cmd, words).options.length > 0) {
        void pickAndRun(cmd, words);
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
