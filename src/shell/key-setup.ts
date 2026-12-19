/**
 * `/settings keys` sets up the keys that open agent modes, without editing
 * settings.json: which backend and model each key asks, what it may do
 * (read-write, read-only, jailed, terminal only), a jail's web, history, its
 * system prompt, its label; new keys from the free ones, and removing keys.
 * ← past a mode's leftmost switch opens its menu here. Every change is
 * saved to settings.json (agentModes) and the modes are registered again at
 * once, so it applies to the next query.
 *
 *   /settings keys                       menu: every key, then `new`
 *   /settings keys new                   menu: the free keys
 *   /settings keys <key>                 menu: the key's fields (a free key's too)
 *   /settings keys <key> <field>         menu: the field's values
 *   /settings keys <key> <field> <v>     set it
 *   /settings keys <key> remove          take the key away
 *
 * `new <key>` is the same as `<key>`: it is the way the menu reaches a free
 * key. The menus are levels of the `keys` section of /settings, so they also
 * complete as you type.
 *
 * Each key that exists also has a command of its own, so a key can be set up
 * without naming /settings (frontends without the input handler's `/` + key
 * switch run it too):
 *
 *   /<key>                        the key in a line
 *   /<key> print                  its whole card, then its settings.json entry
 *   /<key> <field> <value>        set it, as /settings keys <key> <field> <value>
 *   /<key> <backend>              pick its backend, as /settings keys <key> backend
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expandHome } from "../agent/tools/expand-home.js";
import type { EventBus } from "../core/event-bus.js";
import { CONFIG_DIR, JAIL_WEB_DEFAULT, type AgentModeConfig, type AgentModeSetting, type JailSettings, type Settings } from "../core/settings.js";
import type { CommandOption } from "../extensions/slash-commands/events.js";
import { palette as p } from "../utils/palette.js";
import { modelDisplayName } from "../utils/model-label.js";
import {
  BUILTIN_MODES,
  listBackendModels,
  modeNeeds,
  needList,
  routeQuery,
  SAFE_TRIGGERS,
  shownFolder,
  type MountedAgentModes,
} from "./agent-modes.js";
import { COLOUR_NAMES, defaultColourName, modeColour, parseColour } from "./mode-style.js";

/** The command that sets the keys up, as messages name it. */
const SETUP = "/settings keys";

/** The fields of a key, in the order its menu lists them. */
const FIELDS = ["backend", "model", "access", "web", "history", "color", "prompt", "prompt-mode", "label", "remove"] as const;
type Field = (typeof FIELDS)[number];

/** Where the prompt menu finds prompt files (~/.agent-sh/prompts). */
const PROMPTS_DIR = path.join(CONFIG_DIR, "prompts");

/** The files in PROMPTS_DIR a menu can offer: no hidden ones, none whose
 *  name has a space or reads as another value of the menu. */
function promptFiles(): string[] {
  try {
    return fs.readdirSync(PROMPTS_DIR, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && !entry.name.startsWith(".") && !/\s/.test(entry.name))
      .map((entry) => entry.name)
      .filter((name) => name !== "default" && name !== "text")
      .sort();
  } catch {
    return [];
  }
}

/** A key's own prompt text (`systemPrompt`), if it has one. */
const ownText = (cfg: AgentModeConfig): string | undefined =>
  typeof cfg.systemPrompt === "string" && cfg.systemPrompt.trim() ? cfg.systemPrompt.trim() : undefined;

/** A key's prompt file (`systemPromptFile`), when no own text wins over it. */
const ownFile = (cfg: AgentModeConfig): string | undefined =>
  ownText(cfg) ? undefined : cfg.systemPromptFile || undefined;

/** `text` on one line, at most `max` characters. */
const clip = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** What a key without a prompt of its own is told (see agent-modes' builtinPrompt). */
const builtinPromptText = (cfg: AgentModeConfig): string =>
  cfg.history === false
    ? "the backend's own (CLAUDE.md, AGENTS.md, skills)"
    : cfg.terminalOnly
      ? "the terminal explainer (built in), added to the backend's own"
      : "the terminal helper (built in), added to the backend's own";

/** How a key's own prompt meets the backend's (`systemPromptMode`). */
const PROMPT_MODE = {
  append: "append — added to the backend's own instructions",
  replace: "replace — sent instead of the backend's own (the access rules stay)",
} as const;

const promptModeOf = (cfg: AgentModeConfig): keyof typeof PROMPT_MODE =>
  cfg.systemPromptMode === "replace" ? "replace" : "append";

/** A key's prompt in a few words: its text, its file, or the built-in one. */
const promptText = (cfg: AgentModeConfig): string => {
  const text = ownText(cfg);
  if (text) return `"${clip(text, 40)}"`;
  return ownFile(cfg) ?? builtinPromptText(cfg);
};

const ACCESS = {
  rw: "read-write",
  r: "read-only: no file writes, a read-only sandbox for commands",
  j: "jailed: files change only in this project",
  t: "terminal only: no tools, answers from your terminal's text",
} as const;
type Access = keyof typeof ACCESS;

export interface KeySetupDeps {
  bus: EventBus;
  /** Handler registry: backend:names, backend:capabilities, backend:models. */
  call: (name: string, ...args: unknown[]) => unknown;
  /** Define a handler: backend:home, your backend for /settings and /backend. */
  define: (name: string, fn: (...args: any[]) => any) => unknown;
  /** Where agentModes is read from and saved to. */
  settings: { get(): Settings; update(patch: Record<string, unknown>): boolean | void };
  /** The registered modes: reload() after a change. */
  modes: MountedAgentModes;
  /** Display names for models (settings `modelLabels`). */
  modelLabels?: () => Record<string, string> | undefined;
}

/** What a key is now: its own mode, another key's alias, or free. */
type KeyState =
  | { kind: "own"; config: AgentModeConfig }
  | { kind: "alias"; target: string }
  | { kind: "free" };

const accessOf = (cfg: AgentModeConfig): Access =>
  cfg.terminalOnly ? "t" : cfg.readOnly ? "r" : cfg.jail ? "j" : "rw";

export function registerKeySetup(deps: KeySetupDeps): void {
  const { bus, call, settings, modes } = deps;

  const raw = (): Record<string, AgentModeSetting> =>
    (settings.get().agentModes ?? {}) as Record<string, AgentModeSetting>;

  const stateOf = (key: string): KeyState => {
    const value = raw()[key];
    if (value && typeof value === "object") return { kind: "own", config: value };
    if (typeof value === "string") return { kind: "alias", target: value };
    if (value === undefined && BUILTIN_MODES[key]) return { kind: "own", config: { ...BUILTIN_MODES[key] } };
    return { kind: "free" };
  };

  /** The config a change starts from: the key's own, a copy of the mode an
   *  alias opens (without its cosmetics), or a fresh one for a free key. */
  const editable = (key: string): AgentModeConfig => {
    const state = stateOf(key);
    if (state.kind === "own") return { ...state.config };
    if (state.kind === "alias") {
      const target = stateOf(state.target);
      if (target.kind !== "own") return {};
      const { label: _label, promptIcon: _icon, indicator: _indicator, ...rest } = target.config;
      return rest;
    }
    return {};
  };

  /** A jailed key's web: its own setting, else the `jail` section's. */
  const webOf = (cfg: AgentModeConfig): string => {
    const own = typeof cfg.jail === "object" && cfg.jail !== null ? cfg.jail.web : undefined;
    if (own !== undefined) return own ? "on" : "off";
    return `${(settings.get().jail?.web ?? JAIL_WEB_DEFAULT) ? "on" : "off"} (default)`;
  };
  const WEB = {
    on: "the internet; nothing on this machine is reachable",
    off: "loopback only; nix still downloads through its daemon",
    default: "as the jail settings say",
  } as const;

  const backendNames = (): string[] => {
    const names = call("backend:names");
    return Array.isArray(names) ? names.map(String) : [];
  };
  const home = (): string | undefined => modes.homeBackend() ?? undefined;

  /** Where a key with this config asks, and who answers. */
  const routeOf = (cfg: AgentModeConfig) => {
    const asked = cfg.backend ?? home();
    return { asked, ...routeQuery(call, asked, modeNeeds(cfg)) };
  };

  const modelText = (backend: string | undefined, model?: string, provider?: string): string =>
    modelDisplayName(model, provider, backend, deps.modelLabels?.()) ?? model ?? "";

  const backendText = (cfg: AgentModeConfig): string => {
    if (cfg.preset && !cfg.backend && !cfg.model) return `preset ${cfg.preset}`;
    const r = routeOf(cfg);
    const asked = cfg.backend
      ? `${cfg.backend}${cfg.model ? ` (${modelText(cfg.backend, cfg.model, cfg.provider)})` : ""}`
      : `${r.asked ?? "none yet"} (your backend)`;
    if (r.from) return `${asked} → ${r.backend}`;
    if (r.missing.length > 0) return `${asked} — cannot enforce ${needList(r.missing)}`;
    return asked;
  };

  const labelOf = (key: string, cfg: AgentModeConfig): string =>
    cfg.label ?? (key === ">" ? "agent" : `agent ${key}`);

  const aliasesOf = (key: string): string[] =>
    Object.entries(raw()).filter(([, value]) => value === key).map(([alias]) => alias);

  /** One line about a key, for the first menu and the summary. */
  const keyLine = (key: string): string => {
    const state = stateOf(key);
    if (state.kind === "free") return "free — set it up";
    if (state.kind === "alias") {
      const target = stateOf(state.target);
      return `opens ${state.target}${target.kind === "own" ? ` (${labelOf(state.target, target.config)})` : ""}`;
    }
    const cfg = state.config;
    const parts = [labelOf(key, cfg), backendText(cfg), ACCESS[accessOf(cfg)].split(":")[0]!];
    if (accessOf(cfg) === "j" && webOf(cfg).startsWith("off")) parts.push("web off");
    if (cfg.history === false) parts.push("history off");
    if (cfg.color) parts.push(`colour ${cfg.color}`);
    const file = ownFile(cfg);
    if (ownText(cfg) || file) parts.push(file ? `prompt ${path.basename(file)}` : "own prompt");
    const aliases = aliasesOf(key);
    if (aliases.length > 0) parts.push(`also ${aliases.join(" ")}`);
    return parts.join(" · ");
  };

  /** Own keys first (as registered), then aliases, then free keys. */
  const orderedKeys = (): string[] => {
    const own = modes.modes().map((mode) => mode.trigger);
    const rest = SAFE_TRIGGERS.filter((key) => !own.includes(key));
    const aliases = rest.filter((key) => stateOf(key).kind === "alias");
    const free = rest.filter((key) => stateOf(key).kind === "free");
    return [...own, ...aliases, ...free];
  };

  // ── Menus ──────────────────────────────────────────────────────

  const freeKeys = (): string[] => orderedKeys().filter((key) => stateOf(key).kind === "free");

  /** The keys that exist, then `new` while a key is free. */
  const keysMenu = (): CommandOption[] => {
    const free = freeKeys();
    return [
      ...orderedKeys()
        .filter((key) => stateOf(key).kind !== "free")
        .map((key) => ({ value: key, description: keyLine(key) })),
      ...(free.length > 0 ? [{ value: "new", description: `set up a free key: ${free.join(" ")}` }] : []),
    ];
  };

  /** The free keys, each in the colour it would wear. */
  const newMenu = (): CommandOption[] =>
    freeKeys().map((key) => ({
      value: key,
      description: `${keyColour(key)}■${p.reset} ${defaultColourName(key)} — pick what to set first`,
    }));

  /** The `keys` row of /settings: each key that exists, and how many are free. */
  const keysSummary = (): string => {
    const own = orderedKeys().filter((key) => stateOf(key).kind !== "free").map((key) => {
      const state = stateOf(key);
      return state.kind === "alias" ? `${key} opens ${state.target}` : `${key} ${labelOf(key, editable(key))}`;
    });
    const free = freeKeys().length;
    return `${own.join(" · ")}${free > 0 ? ` — ${free} free` : ""}`;
  };

  const keyMenu = (key: string): CommandOption[] => {
    const state = stateOf(key);
    const cfg = editable(key);
    const r = routeOf(cfg);
    const access = accessOf(cfg);
    const rows: CommandOption[] = [
      { value: "backend", description: backendText(cfg) },
      {
        value: "model",
        description: cfg.model
          ? modelText(cfg.backend ?? r.backend, cfg.model, cfg.provider)
          : `${r.backend ?? "the backend"}'s current model`,
      },
      { value: "access", description: ACCESS[access].split(":")[0]! },
    ];
    if (access === "j") rows.push({ value: "web", description: `${webOf(cfg)} — the jail's network` });
    rows.push(
      { value: "history", description: cfg.history === false ? "off — a folder agent, no terminal history" : "on — your recent commands reach the agent" },
      {
        value: "color",
        description: cfg.color
          ? `${parseColour(cfg.color) ?? ""}■${p.reset} ${cfg.color}`
          : `default — ${defaultColourName(key)}`,
      },
      { value: "prompt", description: promptText(cfg) },
    );
    if (ownText(cfg) || ownFile(cfg)) rows.push({ value: "prompt-mode", description: PROMPT_MODE[promptModeOf(cfg)] });
    rows.push({ value: "label", description: `${labelOf(key, cfg)} — type a new one`, edit: true });
    if (state.kind === "alias") rows.push({ value: "remove", description: `${key} stops opening ${state.target}` });
    else if (state.kind === "own" && key !== ">") rows.push({ value: "remove", description: `take ${key} away` });
    return rows;
  };

  /** A backend's note for this key: what it cannot enforce, and the outcome. */
  const enforcementNote = (backend: string, cfg: AgentModeConfig): string => {
    const r = routeQuery(call, backend, modeNeeds(cfg));
    if (r.from) return `cannot enforce ${needList(r.missing)}: answers on ${r.backend}`;
    if (r.missing.length > 0) return `cannot enforce ${needList(r.missing)}: refused`;
    return "";
  };

  const fieldMenu = (key: string, field: string): CommandOption[] => {
    const cfg = editable(key);
    switch (field as Field) {
      case "backend": {
        const yours = home();
        const note = yours ? enforcementNote(yours, cfg) : "";
        return [
          {
            value: "default",
            description: [`your backend, ${yours ?? "none yet"}: follows /settings backend`, note].filter(Boolean).join("; "),
            active: !cfg.backend,
          },
          ...backendNames().map((name) => ({
            value: name,
            description: enforcementNote(name, cfg),
            active: cfg.backend === name,
          })),
        ];
      }
      case "model": {
        const backend = routeOf(cfg).backend;
        if (!backend) return [];
        const models = listBackendModels(bus, call, backend);
        return [
          { value: "default", description: `${backend}'s current model`, active: !cfg.model },
          ...models.map((m) => {
            const value = m.provider && m.provider !== backend ? `${m.id}@${m.provider}` : m.id;
            const shown = modelText(backend, m.id, m.provider);
            return {
              value,
              description: `${backend}${shown && shown !== value ? ` · ${shown}` : ""}`,
              active: cfg.model === m.id && (!cfg.provider || cfg.provider === m.provider),
            };
          }),
        ];
      }
      case "access":
        return (Object.keys(ACCESS) as Access[]).map((level) => {
          const note = level === "rw" ? "" : enforcementNote(routeOf(cfg).asked ?? "", withAccess(cfg, level));
          return {
            value: level,
            description: `${ACCESS[level]}${note ? ` — ${routeOf(cfg).asked} ${note}` : ""}`,
            active: accessOf(cfg) === level,
          };
        });
      case "web": {
        if (accessOf(cfg) !== "j") return [];
        const now = webOf(cfg);
        return (Object.keys(WEB) as Array<keyof typeof WEB>).map((value) => ({
          value,
          description: WEB[value],
          active: value === "default" ? now.endsWith("(default)") : now === value,
        }));
      }
      case "history":
        return [
          { value: "on", description: "your recent commands and their output reach the agent", active: cfg.history !== false },
          { value: "off", description: "a folder agent: a fresh coding agent here, no terminal history", active: cfg.history === false },
        ];
      case "color": {
        const now = cfg.color?.toLowerCase();
        return [
          { value: "default", description: `the key's own — ${defaultColourName(key)}`, active: !cfg.color },
          ...(Object.keys(COLOUR_NAMES) as string[]).map((name) => ({
            value: name,
            description: `${COLOUR_NAMES[name]!}■${p.reset} ${name}`,
            active: now === name,
          })),
          { value: "hex", description: "type #rrggbb", edit: true },
        ];
      }
      case "prompt": {
        const text = ownText(cfg);
        const file = ownFile(cfg);
        const shown = file ? path.resolve(expandHome(file)) : undefined;
        const files = promptFiles();
        const rows: CommandOption[] = [
          { value: "default", description: builtinPromptText(cfg), active: !text && !file },
          ...files.map((name) => {
            const full = path.join(PROMPTS_DIR, name);
            return { value: name, description: shownFolder(full), active: shown === full };
          }),
        ];
        // A file of the key's own from elsewhere is listed too, as it is set.
        if (file && !files.some((name) => path.join(PROMPTS_DIR, name) === shown) && !/\s/.test(file)) {
          rows.push({ value: file, description: "set now", active: true });
        }
        rows.push({
          value: "text",
          description: text ? `"${clip(text, 50)}" — type new instructions` : "type the instructions, on one line",
          active: !!text,
          edit: true,
        });
        return rows;
      }
      case "prompt-mode":
        if (!ownText(cfg) && !ownFile(cfg)) return [];
        return (Object.keys(PROMPT_MODE) as Array<keyof typeof PROMPT_MODE>).map((value) => ({
          value,
          description: PROMPT_MODE[value].split(" — ")[1],
          active: promptModeOf(cfg) === value,
        }));
      default:
        return [];
    }
  };

  /** The menu after `/settings keys` and `words`. */
  const keysSectionMenu = (words: string[]): CommandOption[] => {
    if (words.length === 0) return keysMenu();
    if (words[0] === "new") {
      if (words.length === 1) return newMenu();
      words = words.slice(1);
    }
    const [key, field] = words;
    if (!SAFE_TRIGGERS.includes(key!)) return [];
    if (words.length === 1) return keyMenu(key!);
    if (words.length === 2) return fieldMenu(key!, field!);
    return [];
  };

  // ── Changes ────────────────────────────────────────────────────

  const info = (message: string) => bus.emit("ui:info", { message });
  const error = (message: string) => bus.emit("ui:error", { message });

  /** Save `agentModes` entries (undefined removes one) and register the modes again. */
  const save = (entries: Record<string, AgentModeSetting | undefined>, said: string): void => {
    if (settings.update({ agentModes: entries }) === false) {
      error(`${said} — not saved: settings.json could not be written, nothing changed`);
      return;
    }
    modes.reload();
    // A key added, removed or renamed has a command of its own either way.
    syncKeyCommands();
    info(`${said} (saved)`);
  };

  const setField = (key: string, field: string, value: string): void => {
    const before = editable(key);
    const cfg: Record<string, unknown> = { ...before };
    switch (field as Field) {
      case "backend": {
        if (!value) return error(`${SETUP} ${key} backend: name one: default, ${backendNames().join(", ")}`);
        if (value === "default") {
          Object.assign(cfg, { backend: undefined, provider: undefined, model: undefined, preset: undefined });
        } else {
          const names = backendNames();
          if (names.length > 0 && !names.includes(value)) {
            return error(`No backend "${value}" (available: ${names.join(", ")})`);
          }
          if (before.backend !== value) Object.assign(cfg, { provider: undefined, model: undefined });
          Object.assign(cfg, { backend: value, preset: undefined });
        }
        break;
      }
      case "model": {
        if (!value) return error(`${SETUP} ${key} model: name one, or default`);
        if (value === "default") {
          Object.assign(cfg, { provider: undefined, model: undefined });
        } else {
          // A model belongs to a backend: the key now asks the one that answers.
          const backend = routeOf(before).backend;
          if (!backend) return error("No backend to pick a model on yet");
          const at = value.lastIndexOf("@");
          const id = at > 0 ? value.slice(0, at) : value;
          const provider = at > 0 ? value.slice(at + 1) : undefined;
          Object.assign(cfg, { backend, model: id, provider, preset: undefined });
        }
        break;
      }
      case "access": {
        if (!(value in ACCESS)) return error(`${SETUP} ${key} access: one of rw, r, j, t`);
        Object.assign(cfg, withAccess(before, value as Access, true));
        break;
      }
      case "web": {
        if (accessOf(before) !== "j") return error(`${SETUP} ${key} web: only for a jailed key (set access to j first)`);
        if (!(value in WEB)) return error(`${SETUP} ${key} web: on, off or default`);
        const own: JailSettings = typeof before.jail === "object" && before.jail !== null ? { ...before.jail } : {};
        if (value === "default") delete own.web;
        else own.web = value === "on";
        cfg.jail = Object.keys(own).length > 0 ? own : true;
        break;
      }
      case "history":
        if (value !== "on" && value !== "off") return error(`${SETUP} ${key} history: on or off`);
        cfg.history = value === "off" ? false : undefined;
        break;
      case "color": {
        if (value === "default") {
          cfg.color = undefined;
          break;
        }
        // `hex #rrggbb` is how the menu's own row reads; the hex is what is saved.
        const prefixed = value.startsWith("hex ");
        const typed = prefixed ? value.slice(4).trim() : value;
        if (!parseColour(typed) || (prefixed && !typed.startsWith("#"))) {
          return error(`${SETUP} ${key} color: a name (red, orange, …), #rrggbb, or default`);
        }
        cfg.color = typed.startsWith("#") ? typed : typed.toLowerCase();
        break;
      }
      case "prompt": {
        const space = value.indexOf(" ");
        const first = space === -1 ? value : value.slice(0, space);
        if (!value) {
          const files = promptFiles();
          return error(`${SETUP} ${key} prompt: default, text <instructions>, or a file (${
            files.length > 0 ? files.join(", ") : `none in ${shownFolder(PROMPTS_DIR)} yet`})`);
        }
        if (value === "default") {
          Object.assign(cfg, { systemPrompt: undefined, systemPromptFile: undefined, systemPromptMode: undefined });
        } else if (first === "text") {
          const text = space === -1 ? "" : value.slice(space + 1).trim();
          if (!text) return error(`${SETUP} ${key} prompt text: type the instructions after it`);
          Object.assign(cfg, { systemPrompt: text, systemPromptFile: undefined });
        } else {
          // A bare name is a file in ~/.agent-sh/prompts; a path is any file.
          const file = value.includes("/") || value.startsWith("~")
            ? path.resolve(expandHome(value))
            : path.join(PROMPTS_DIR, value);
          if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
            return error(`${SETUP} ${key} prompt: no file ${shownFolder(file)}`);
          }
          Object.assign(cfg, { systemPrompt: undefined, systemPromptFile: shownFolder(file) });
        }
        break;
      }
      case "prompt-mode": {
        if (!ownText(before) && !ownFile(before)) {
          return error(`${SETUP} ${key} prompt-mode: only for a key with a prompt of its own (set prompt first)`);
        }
        if (!(value in PROMPT_MODE)) return error(`${SETUP} ${key} prompt-mode: append or replace`);
        cfg.systemPromptMode = value === "replace" ? "replace" : undefined;
        break;
      }
      case "label":
        cfg.label = value || undefined;
        break;
      default:
        return error(`${SETUP} ${key}: set one of ${FIELDS.join(", ")}`);
    }
    const after = cfg as AgentModeConfig;
    const shown: Record<Field, () => string> = {
      backend: () => backendText(after),
      model: () => after.model ? modelText(after.backend, after.model, after.provider) : "the backend's current model",
      access: () => ACCESS[accessOf(after)].split(":")[0]!,
      web: () => webOf(after),
      history: () => (after.history === false ? "off" : "on"),
      color: () => after.color ?? `default (${defaultColourName(key)})`,
      prompt: () => promptText(after),
      "prompt-mode": () => promptModeOf(after),
      label: () => labelOf(key, after),
      remove: () => "",
    };
    const who = stateOf(key).kind === "own" ? `${key} ${labelOf(key, after)}` : `${key} (new key)`;
    save({ [key]: cfg as AgentModeSetting }, `${who}: ${field} ${shown[field as Field]()}`);
  };

  const removeKey = (key: string): void => {
    const state = stateOf(key);
    if (key === ">") return error("> stays: it is the main key. Change what it asks instead (/settings keys >).");
    if (state.kind === "free") return info(`${key} is free already`);
    // A built-in key turns off with false; any other key's entry goes away,
    // and so do the aliases that would open nothing now.
    const entries: Record<string, AgentModeSetting | undefined> = { [key]: BUILTIN_MODES[key] ? false : undefined };
    if (state.kind === "own") for (const alias of aliasesOf(key)) entries[alias] = undefined;
    const freed = Object.keys(entries).filter((k) => k !== key);
    save(entries, `${key} removed${freed.length > 0 ? `, and its aliases ${freed.join(" ")}` : ""}`);
  };

  // ── One command per key ────────────────────────────────────────

  /** What `/<key>` says it is: a key of its own by its label, an alias by
   *  the key and label it opens. */
  const descriptionOf = (key: string): string => {
    const state = stateOf(key);
    let what: string;
    if (state.kind === "alias") {
      const target = stateOf(state.target);
      what = `opens ${state.target}${target.kind === "own" ? ` (${labelOf(state.target, target.config)})` : ""}`;
    } else {
      what = labelOf(key, state.kind === "own" ? state.config : {});
    }
    return `${what}: alone switches to it; print, or a field to set it up`;
  };

  /** `/<key> print`: the key's card in full, then its entry in settings.json. */
  const printKey = (key: string): void => {
    const card = modes.card(key, process.stdout.columns || 80, { full: true });
    const entry = raw()[key];
    const lines = [...card, ""];
    if (entry === undefined) {
      lines.push(`agentModes["${key}"]: none — the built-in key`);
    } else {
      lines.push(`agentModes["${key}"] in settings.json:`);
      // Dimmed, so the card above stays the thing you read.
      for (const line of JSON.stringify(entry, null, 2).split("\n")) lines.push(`  ${p.dim}${line}${p.reset}`);
    }
    info(lines.join("\n"));
  };

  /** What `/<key>` does: bare it names the key (a frontend without the input
   *  handler's switch runs it), a field sets it up as /settings keys <key> does,
   *  and a backend name right after it picks that backend. */
  const keyCommand = (key: string): { menu: (words: string[]) => CommandOption[]; handler: (args: string) => void } => ({
    menu: (words) => {
      if (words.length === 0) {
        return [
          {
            value: "print",
            description: "the key's card: backend, model, access, colour, the whole prompt, its settings.json entry",
          },
          ...keyMenu(key),
        ];
      }
      if (words.length === 1) return fieldMenu(key, words[0]!);
      return [];
    },
    handler: (args) => {
      const words = args.split(/\s+/).filter(Boolean);
      const [first, ...rest] = words;
      if (!first) return info(`${key}: ${keyLine(key)}`);
      if (first === "print") return printKey(key);
      if (first === "remove") return removeKey(key);
      // A field wins over a backend of the same name.
      if ((FIELDS as readonly string[]).includes(first)) return setField(key, first, rest.join(" "));
      const names = backendNames();
      if (rest.length === 0 && names.includes(first)) return setField(key, "backend", first);
      error(`/${key}: no field or backend "${first}" ` +
        `(fields: ${FIELDS.join(", ")}; backends: ${names.join(", ") || "none"})`);
    },
  });

  /** The keys whose `/<key>` command is registered now, and its wording: a
   *  description that changed is registered again. */
  const keyCommands = new Map<string, string>();

  /** Give every key that exists its command, and take back the ones whose
   *  key is free now (removed, or turned off). Called at start and after
   *  every save, so the commands follow the settings. */
  const syncKeyCommands = (): void => {
    const wanted = new Map(orderedKeys()
      .filter((key) => stateOf(key).kind !== "free")
      .map((key) => [key, descriptionOf(key)] as [string, string]));
    for (const [key, description] of [...keyCommands]) {
      if (wanted.get(key) === description) continue;
      bus.emit("command:unregister", { name: `/${key}` });
      keyCommands.delete(key);
    }
    for (const [key, description] of wanted) {
      if (keyCommands.has(key)) continue;
      try {
        bus.emit("command:register", { name: `/${key}`, description, ...keyCommand(key) });
        keyCommands.set(key, description);
      } catch (err) {
        // Another extension took the name: say so, and keep the other keys.
        error(`/${key}: not registered: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  /** The ← picker in a mode's prompt kept its changes: save them to the
   *  key's entry, as /settings keys would. The live mode already has them, so no
   *  reload() — that would close the open mode. */
  bus.on("agent-modes:save", (e) => {
    const before = editable(e.key);
    const cfg: Record<string, unknown> = { ...before };
    if (e.access) Object.assign(cfg, withAccess(before, e.access, true));
    if (e.history !== undefined) cfg.history = e.history ? undefined : false;
    if (e.thinking !== undefined) cfg.thinking = e.thinking;
    if (e.agent !== undefined) cfg.agent = e.agent === "" ? undefined : e.agent;
    if (e.web !== undefined) {
      const own: JailSettings = typeof cfg.jail === "object" && cfg.jail !== null ? { ...(cfg.jail as JailSettings) } : {};
      own.web = e.web;
      cfg.jail = Object.keys(own).length > 0 ? own : true;
    }
    if (e.model) {
      Object.assign(cfg, {
        backend: e.model.backend, model: e.model.id, provider: e.model.provider, preset: undefined,
      });
    }
    if (e.preset) Object.assign(cfg, { preset: e.preset, backend: undefined, model: undefined, provider: undefined });
    // Deprecated: the modes do not follow up by themselves any more.
    cfg.followUp = undefined;
    if (settings.update({ agentModes: { [e.key]: cfg } }) === false) {
      error(`${e.key}: not saved: settings.json could not be written`);
    }
  });

  /** The colour a key's sign is drawn in: the colour setting of the mode it
   *  opens (an alias wears its target's), else the key's own. */
  const keyColour = (key: string): string => {
    const cfg = editable(key);
    return modeColour({ color: cfg.color ? parseColour(cfg.color) : undefined }, key);
  };

  const summary = (): void => {
    const lines = orderedKeys()
      .filter((key) => stateOf(key).kind !== "free")
      .map((key) => `  ${keyColour(key)}${key}${p.reset}  ${keyLine(key)}`);
    const free = orderedKeys().filter((key) => stateOf(key).kind === "free");
    info([
      `Your backend: ${home() ?? "none yet"} — keys without a backend of their own ask it (/settings backend)`,
      "Keys:",
      ...lines,
      ...(free.length > 0 ? [`Free: ${free.join(" ")} — ${SETUP} new <key> sets one up`] : []),
    ].join("\n"));
  };

  /** `/settings keys …`: the words after `keys`. */
  const keysSectionHandler = (args: string): void => {
    let words = args.split(/\s+/).filter(Boolean);
    if (words.length === 0) return summary();
    if (words[0] === "new") {
      if (words.length === 1) {
        const free = freeKeys();
        return info(free.length > 0
          ? `Free: ${free.join(" ")} — ${SETUP} new <key> <field> <value> sets one up`
          : "No key is free: every key is set up");
      }
      words = words.slice(1);
    }
    const [key, field, ...rest] = words;
    if (!SAFE_TRIGGERS.includes(key!)) {
      return error(`${SETUP}: no key "${key}" (keys: ${SAFE_TRIGGERS.join(" ")}, or new)`);
    }
    if (!field) return info(`${key}: ${keyLine(key!)}\nSet it with ${SETUP} ${key} <${FIELDS.join("|")}> …`);
    if (field === "remove") return removeKey(key!);
    return setField(key!, field, rest.join(" "));
  };

  bus.emit("settings:register-section", {
    name: "keys",
    order: 10,
    description: keysSummary,
    menu: keysSectionMenu,
    handler: keysSectionHandler,
  });

  // Your backend is the one you chose, also while a pinned key's query has
  // another one active: /settings backend and /backend mark it.
  deps.define("backend:home", () => home() ?? null);

  syncKeyCommands();
}

/** `cfg` with access `level`; `explicit` writes undefined for the flags
 *  that are off, so saving removes them. */
function withAccess(cfg: AgentModeConfig, level: Access, explicit = false): AgentModeConfig {
  const off = explicit ? undefined : false;
  return {
    ...cfg,
    readOnly: level === "r" ? true : off,
    // A key that keeps j keeps its jail options.
    jail: level === "j" ? (typeof cfg.jail === "object" && cfg.jail !== null ? cfg.jail : true) : off,
    terminalOnly: level === "t" ? true : off,
  } as AgentModeConfig;
}
