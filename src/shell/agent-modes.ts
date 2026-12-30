import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BusEvents, EventBus } from "../core/event-bus.js";
import {
  JAIL_WEB_DEFAULT, mergeJailSettings,
  type AgentModeConfig, type AgentModeSetting, type AgentPreset, type JailSettings, type Settings,
} from "../core/settings.js";
import { palette as p } from "../utils/palette.js";
import { modelDisplayName } from "../utils/model-label.js";
import { renderBoxFrame } from "../utils/box-frame.js";
import { wrapLine } from "../utils/markdown.js";
import type { InputModeConfig, ModePicker } from "./host-types.js";
import { defaultColourName, modeColour, modePromptIcon, parseColour, styledIcon } from "./mode-style.js";
import { conversationKey } from "./conversation.js";

/** One entry of a backend's model list. */
export interface ModelRef {
  id: string;
  provider: string;
  /** Human-readable name reported by the backend. */
  label?: string;
  /** Thinking levels this model accepts, when the backend reports them. */
  reasoningLevels?: string[];
}

/** The parts of the ← picker, left to right: history, access, agent, model, thinking. */
type Segment = "h" | "rw" | "w" | "agent" | "model" | "think";

/** Lines of a mode's own instructions the card shows before "… more lines". */
const CARD_INSTRUCTION_LINES = 5;

/** The columns a card row's label takes: the name, then a space. A value
 *  starts there, and a wrapped one goes on under itself. */
const CARD_LABEL_WIDTH = 11;

/** What renderBoxFrame takes off a card's width for the two borders and the
 *  spaces around the text, and the columns a row's value therefore has
 *  left: `width - CARD_FRAME_WIDTH - CARD_LABEL_WIDTH`. */
const CARD_FRAME_WIDTH = 4;

/**
 * What a mode with terminal history on (and no system prompt of its own)
 * adds to the backend's prompt: the terminal helper. With history off the
 * mode is a folder agent and the backend keeps its own instructions only.
 */
export const TERMINAL_HELPER_PROMPT = [
  "You are a terminal helper: the user works in their shell, and the commands they ran, with their output, reach you as <shell_events>.",
  "- When the user wants something done in the terminal, give them the command: stage it at their prompt with suggest_command, and say in a sentence what it does and why. One command at a time — the next step, not a script.",
  "- When <shell_events> shows a command they just ran, start from its result: say what happened (an error, a surprise, success) and what it means, then stage the next command if there is one.",
  "- When they ask you to do the work yourself, or it needs many steps, use your tools as usual.",
].join("\n");

/**
 * What a terminal-only mode with history on (the built-in `?`) adds instead
 * of the helper: it explains the terminal and nothing else. It has no tools
 * besides staging a command, so it must not claim to have looked anywhere.
 */
export const TERMINAL_EXPLAINER_PROMPT = [
  "You are a terminal explainer. All you see is the text of the user's terminal: the commands they ran and their output, in <shell_events>. You have no access to files, folders or a shell, so never claim to have opened, listed or run anything.",
  "- Explain what the terminal shows: what a command did, what its output or error means, and why. Quote the lines that matter.",
  "- When the terminal does not show enough to tell, say what is missing and stage the command that would show it with suggest_command.",
  "- Keep it short and plain.",
].join("\n");

/** The built-in `?` key: explains what the terminal shows, from its text only. */
export const EXPLAIN_MODE: Readonly<AgentModeConfig> = Object.freeze({ label: "explain", terminalOnly: true });

/** The keys agent-sh has without any settings, and what they are. A key in
 *  `agentModes` replaces its built-in entry; `false` turns it off. */
export const BUILTIN_MODES: Readonly<Record<string, Readonly<AgentModeConfig>>> = Object.freeze({
  ">": Object.freeze({}),
  "?": EXPLAIN_MODE,
});

/** Answers in place of a backend that cannot enforce what a mode needs:
 *  agent-sh's own agent enforces every restriction. */
export const FALLBACK_BACKEND = "ash";

/** What a mode asks its backend to enforce (BackendCapabilities). */
export type Need = keyof BackendCapabilities;

const NEED_TEXT: Record<Need, string> = {
  readOnly: "read-only",
  jail: "a jail",
  terminalOnly: "terminal-only",
  systemPrompt: "a system prompt",
  agent: "a Claude Code agent",
};

/** "terminal-only and a system prompt". */
export function needList(needs: Need[]): string {
  return needs.map((need) => NEED_TEXT[need]).join(" and ");
}

/** What a mode with these options needs enforced. Read-only and
 *  terminal-only are stricter than a jail and win over it. An agent needs
 *  a backend that can run it (the `agent` capability). */
export function modeNeeds(cfg: Pick<AgentModeConfig,
  "readOnly" | "jail" | "terminalOnly" | "systemPrompt" | "systemPromptFile" | "agent">): Need[] {
  const out: Need[] = [];
  if (cfg.readOnly) out.push("readOnly");
  else if (cfg.jail && !cfg.terminalOnly) out.push("jail");
  if (cfg.terminalOnly) out.push("terminalOnly");
  if ((typeof cfg.systemPrompt === "string" && cfg.systemPrompt.trim()) || cfg.systemPromptFile) {
    out.push("systemPrompt");
  }
  if (typeof cfg.agent === "string" && cfg.agent.trim()) out.push("agent");
  return out;
}

/** Where a query goes: `backend`, and `from` when ash answers in place of
 *  that one. `missing` is what the asked backend cannot enforce; missing
 *  without `from` means no backend here can, and the query is refused. */
export interface RouteResult {
  backend?: string;
  from?: string;
  missing: Need[];
}

/**
 * Route a query that `needs` restrictions and was meant for `backend`: a
 * backend that cannot enforce them hands it to ash (pi and ACP agents run
 * their tools themselves, so read-only or terminal-only cannot be held
 * there), never runs it unrestricted. A backend whose capabilities are
 * unknown (no registry) is taken at its word.
 */
export function routeQuery(
  call: ((name: string, ...args: unknown[]) => unknown) | undefined,
  backend: string | null | undefined,
  needs: Need[],
): RouteResult {
  const name = backend ?? undefined;
  if (!name || !call || needs.length === 0) return { backend: name, missing: [] };
  const missingOn = (candidate: string): Need[] => {
    const caps = call("backend:capabilities", candidate) as BackendCapabilities | null | undefined;
    return needs.filter((need) => caps?.[need] !== true);
  };
  const missing = missingOn(name);
  if (missing.length > 0 && name !== FALLBACK_BACKEND && missingOn(FALLBACK_BACKEND).length === 0) {
    return { backend: FALLBACK_BACKEND, from: name, missing };
  }
  return { backend: name, missing };
}

/** What `backend` can switch to: the live list while it is active, else
 *  what its registration answers (pi: the list from its last boot). */
export function listBackendModels(
  bus: EventBus,
  call: ((name: string, ...args: unknown[]) => unknown) | undefined,
  backend: string,
): ModelRef[] {
  const active = (call?.("backend:active") as ActiveBackend | null | undefined)?.name;
  if (backend === active) {
    const live = bus.emitPipe("config:get-models", { models: [], active: null });
    if (Array.isArray(live?.models) && live.models.length > 0) {
      return live.models.map(({ id, provider, label, reasoningLevels }) => ({ id, provider, label, reasoningLevels }));
    }
  }
  const listed = call?.("backend:models", backend);
  return Array.isArray(listed) ? (listed as ModelRef[]) : [];
}

/** A route and the target the query is sent with (backend and model). */
interface Route extends RouteResult {
  target: Target | undefined;
}

export interface ResolvedAgentMode extends AgentModeConfig {
  trigger: string;
  /** More characters that open this same mode (settings: `"#": ">"`). */
  aliases: string[];
  label: string;
  promptIcon: string;
  indicator: string;
  readOnly: boolean;
  terminalOnly: boolean;
  jail: boolean;
  /** The jail's options: the `jail` section with the key's own on top (also
   *  for a key that is not jailed, for ← → j). */
  jailOptions: JailSettings;
  history: boolean;
  /** The thinking level this key's queries use; unset: the backend's own. */
  thinking: string | undefined;
  /** Whether this key's answers may be handed to other conversations. */
  share: boolean;
  /** The Claude Code agent this key's queries run as; unset: no agent. */
  agent: string | undefined;
  /** The colour this key asked for (settings `color`, as typed); unset: the
   *  key's own colour (see mode-style.ts). */
  color: string | undefined;
  /** The indicator came from settings, so toggling read-only keeps it. */
  indicatorSet: boolean;
}

function defaultMode(trigger: string): ResolvedAgentMode {
  return {
    trigger,
    aliases: [],
    label: trigger === ">" ? "agent" : `agent ${trigger}`,
    promptIcon: trigger === ">" ? "❯" : trigger,
    indicator: "●",
    readOnly: false,
    terminalOnly: false,
    jail: false,
    jailOptions: {},
    history: true,
    thinking: undefined,
    share: true,
    agent: undefined,
    color: undefined,
    indicatorSet: false,
  };
}

/** The prompt indicator for an access level: ● read-write, ◐ jailed, ○ read-only. */
function accessIndicator(restricted: boolean, jail: boolean): string {
  return restricted ? "○" : jail ? "◐" : "●";
}

function resolveOne(trigger: string, raw: AgentModeConfig | boolean, jail?: JailSettings): ResolvedAgentMode | null {
  if (raw === false || raw === null) return null;
  const cfg: AgentModeConfig = raw === true ? {} : raw;
  const base = defaultMode(trigger);
  const restricted = cfg.readOnly === true || cfg.terminalOnly === true;
  const jailed = cfg.jail === true || (typeof cfg.jail === "object" && cfg.jail !== null);
  // A colour no terminal knows would leave the key as it was, so say so.
  const asked = typeof cfg.color === "string" ? cfg.color.trim() : "";
  const colour = parseColour(asked);
  if (asked && !colour) {
    console.warn(
      `[agent-sh] agentModes[${JSON.stringify(trigger)}]: ignoring color ${JSON.stringify(cfg.color)} ` +
      `(a name such as orange, or #rrggbb)`);
  }
  return {
    ...base,
    ...cfg,
    trigger,
    aliases: [],
    label: cfg.label ?? base.label,
    promptIcon: cfg.promptIcon ?? base.promptIcon,
    indicator: cfg.indicator ?? accessIndicator(restricted, jailed),
    readOnly: cfg.readOnly === true,
    terminalOnly: cfg.terminalOnly === true,
    jail: jailed && !restricted,
    jailOptions: mergeJailSettings(jail, typeof cfg.jail === "object" && cfg.jail !== null ? cfg.jail : undefined),
    history: cfg.history !== false,
    thinking: typeof cfg.thinking === "string" && cfg.thinking.trim() ? cfg.thinking.trim() : undefined,
    share: cfg.share !== false,
    agent: typeof cfg.agent === "string" && cfg.agent.trim() ? cfg.agent.trim() : undefined,
    color: colour ? asked : undefined,
    indicatorSet: typeof cfg.indicator === "string",
  };
}

/**
 * Resolve `settings.agentModes` into the triggers the shell will register.
 *
 * The built-in keys (BUILTIN_MODES: `>`, and `?` that explains the terminal)
 * stay available unless a map entry replaces them or turns them off with
 * `false`, so users can add `'`/`"` without re-declaring them. A string
 * value makes that character an alias: `"#": ">"` opens the `>` mode with `#`.
 */
export function resolveAgentModes(
  settings: Pick<Settings, "agentModes" | "jail"> = {},
): ResolvedAgentMode[] {
  // An entry set to undefined (a key /settings keys removed) is no entry at all.
  const raw = Object.fromEntries(Object.entries(settings.agentModes ?? {})
    .filter(([, value]) => value !== undefined)) as Record<string, AgentModeSetting>;

  // `>` comes first, the other built-in keys after yours.
  const missing = (trigger: string) => !Object.prototype.hasOwnProperty.call(raw, trigger);
  const builtin = (trigger: string): [string, AgentModeSetting] => [trigger, { ...BUILTIN_MODES[trigger] }];
  const entries: Array<[string, AgentModeSetting]> = [
    ...(missing(">") ? [builtin(">")] : []),
    ...Object.entries(raw),
    ...Object.keys(BUILTIN_MODES).filter((trigger) => trigger !== ">" && missing(trigger)).map(builtin),
  ];

  const out: ResolvedAgentMode[] = [];
  const aliases: Array<[string, string]> = [];
  for (const [trigger, value] of entries) {
    // ">>" is the second-model setting of the compare prompt, not a key.
    if (trigger === COMPARE_KEY) continue;
    if (!validTrigger(trigger)) {
      console.warn(
        `[agent-sh] agentModes: ignoring trigger ${JSON.stringify(trigger)} ` +
        `(not a safe key; use one of ${SAFE_TRIGGERS.join(" ")})`);
      continue;
    }
    if (typeof value === "string") {
      aliases.push([trigger, value]);
      continue;
    }
    const mode = resolveOne(trigger, value, settings.jail);
    if (mode) out.push(mode);
  }

  for (const [alias, target] of aliases) {
    const mode = out.find((m) => m.trigger === target);
    if (!mode) {
      const why = validTrigger(target) && Object.prototype.hasOwnProperty.call(raw, target)
        ? "is disabled or itself an alias"
        : "is not a mode";
      console.warn(`[agent-sh] agentModes: ignoring alias ${JSON.stringify(alias)}: ${JSON.stringify(target)} ${why}`);
      continue;
    }
    mode.aliases.push(alias);
  }
  return out;
}

/**
 * The keys an agent mode may use. Each is plain ASCII, so it is on every
 * keyboard layout, and none starts a command you type by hand in bash, zsh
 * or fish. Left out on purpose:
 * - `.` `~` `/`: paths (`./x`, `. file`, `.venv/…`, `~/bin/x`, `/usr/…`)
 * - `!` `$` `%` `^` `` ` `` `\`: history, variables, jobs, `^a^b`,
 *   command substitution, `\ls`
 * - `(` `[` `{` `*` `:` `_`: subshells and fish's `(cmd)`, `[ -f x ]`,
 *   groups, globs, the `:` builtin, fish's `_functions`
 * - `;` `&` `|` `)` `]` `}`: shell operators
 * - letters, digits, space, and non-ASCII keys only some layouts have.
 */
export const SAFE_TRIGGERS: readonly string[] = [">", "<", "#", "-", "+", ",", "'", "\"", "?", "=", "@"];

function validTrigger(trigger: string): boolean {
  return SAFE_TRIGGERS.includes(trigger);
}

/** The settings key of the compare prompt's second model (`agentModes[">>"]`).
 *  Not a trigger: it opens no mode from the shell, and is never listed. */
export const COMPARE_KEY = ">>";

/** The id of the compare prompt's input mode. */
export const COMPARE_MODE_ID = "agent-compare";

/** The second model of the `>>` prompt, as `agentModes[">>"]` describes it.
 *  `false` turns the prompt off; an object (possibly empty) turns it on —
 *  without a model, the first ash model that is not the first agent's. */
export type CompareSetting = Pick<AgentModeConfig, "backend" | "provider" | "model"> | false;

/** The `>>` entry of `settings.agentModes`: the second model to ask, `false`
 *  to turn the prompt off. Without an entry it is on with the default second
 *  model: ← in the open prompt is how the entry gets there. */
export function resolveCompareSetting(settings: Pick<Settings, "agentModes"> = {}): CompareSetting {
  const raw = settings.agentModes?.[COMPARE_KEY];
  if (raw === false) return false;
  if (typeof raw !== "object" || raw === null) return {};
  const out: CompareSetting = {};
  if (raw.backend !== undefined) out.backend = raw.backend;
  if (raw.provider !== undefined) out.provider = raw.provider;
  if (raw.model !== undefined) out.model = raw.model;
  return out;
}

/** Validate `settings.agentPresets`: a unique label and something to switch to. */
export function resolveAgentPresets(settings: Pick<Settings, "agentPresets"> = {}): AgentPreset[] {
  const out: AgentPreset[] = [];
  const seen = new Set<string>();
  for (const raw of settings.agentPresets ?? []) {
    const label = typeof raw?.label === "string" ? raw.label.trim() : "";
    if (!label) {
      console.warn(`[agent-sh] agentPresets: ignoring an entry without a label: ${JSON.stringify(raw)}`);
      continue;
    }
    if (!raw.backend && !raw.model) {
      console.warn(`[agent-sh] agentPresets: "${label}" needs a backend or a model`);
      continue;
    }
    if (seen.has(label)) {
      console.warn(`[agent-sh] agentPresets: duplicate label "${label}" ignored`);
      continue;
    }
    seen.add(label);
    out.push({ ...raw, label });
  }
  return out;
}

function modeId(trigger: string): string {
  // Preserve the historical id so extension advisors targeting "agent" keep working.
  return trigger === ">" ? "agent" : `agent-${trigger.codePointAt(0)!.toString(16)}`;
}

/** Who answers a query: a backend and/or a model. */
interface Target {
  label?: string;
  backend?: string;
  provider?: string;
  model?: string;
}

interface ActiveBackend {
  name: string;
  capabilities: BackendCapabilities;
}

export interface Identity {
  name: string;
  model?: string;
  provider?: string;
  label?: string;
}

export interface AgentModeDeps {
  /** ↑/↓ choices; see resolveAgentPresets. */
  presets?: AgentPreset[];
  /** Handler registry (backend:activate, backend:active). Without it modes
   *  cannot switch backends or check what the active one enforces. */
  call?: (name: string, ...args: unknown[]) => unknown;
  /** How long to wait for a backend to confirm a model switch. */
  modelSwitchTimeoutMs?: number;
  /** The backend's last agent:info, when it was announced before registration
   *  (the CLI activates the backend before the shell exists). */
  initialIdentity?: Identity | null;
  /** Display names for models (settings `modelLabels`), read on every draw. */
  modelLabels?: () => Record<string, string> | undefined;
  /** What outlives one registration when the modes are registered again
   *  (mountAgentModes); a fresh one by default. */
  memory?: AgentModeMemory;
  /** The `>>` setting: the second model of the compare prompt (see
   *  resolveCompareSetting, which mountAgentModes passes on). false or unset:
   *  no compare prompt. */
  compare?: CompareSetting;
}

/** What the modes know that a reload (/settings keys changing a key) must keep. */
export interface AgentModeMemory {
  /** The last agent:info. */
  identity: Identity | null;
  /** The last agent:info of each backend, for prompt labels. */
  identities: Map<string, Identity>;
  /** Your backend: the one agent-sh started on, or your last /backend.
   *  Unset until first asked, then the active one. */
  home: string | null;
  /** The folder each backend's last query worked in: asked from another one,
   *  it gets a new conversation. */
  folders: Map<string, string>;
  /** Backends `/new` was typed for while another one was active: their next
   *  query starts a new conversation. */
  fresh: Set<string>;
}

/** The registered modes, and how to take them all back. */
export type AgentModeRegistration = InputModeConfig[] & {
  /** The card of the mode `key` opens — its trigger, or one of its aliases,
   *  drawn with that key's sign as the picker draws it; [] when no mode has
   *  that key. `full` lists every line of the mode's instructions. */
  card(key: string, columns: number, opts?: { full?: boolean }): string[];
  /** Unregister the modes and drop every listener they added. */
  dispose(): void;
};

/** The pinned target of a mode, if it has one (pinned modes have no selector). */
function pinnedTarget(mode: ResolvedAgentMode, presets: AgentPreset[]): Target | undefined {
  if (mode.preset) {
    const preset = presets.find((p) => p.label === mode.preset);
    // An unknown preset name is reported at submit, so the mode stays usable.
    return preset ?? { label: mode.preset };
  }
  if (mode.backend || mode.model) {
    return { backend: mode.backend, provider: mode.provider, model: mode.model };
  }
  return undefined;
}

function modelMatches(identity: Identity | null, target: Target): boolean {
  if (!identity?.model || !target.model) return false;
  const m = identity.model;
  const idMatches = m === target.model || m.endsWith(`/${target.model}`);
  if (!idMatches) return false;
  if (!target.provider) return true;
  return identity.provider === target.provider || m === `${target.provider}/${target.model}`;
}

function expandHome(file: string): string {
  return file === "~" || file.startsWith("~/") ? path.join(os.homedir(), file.slice(1)) : file;
}

/** A folder with the home directory written as ~, for the user to read:
 *  /home/u/x → ~/x, /home/u → ~. Only a leading match counts, so a folder
 *  that merely starts like the home directory stays as it is. */
export function shownFolder(folder: string): string {
  const home = os.homedir().replace(/\/+$/, "");
  if (!home) return folder;
  if (folder === home) return "~";
  const under = `${home}${path.sep}`;
  return folder.startsWith(under) ? `~${path.sep}${folder.slice(under.length)}` : folder;
}

/** The mode's system-prompt text, read fresh so a prompt file can be edited live. */
function loadSystemPrompt(mode: ResolvedAgentMode): { text: string; mode: "append" | "replace" } | undefined {
  const how = mode.systemPromptMode === "replace" ? "replace" : "append";
  if (typeof mode.systemPrompt === "string" && mode.systemPrompt.trim()) {
    return { text: mode.systemPrompt, mode: how };
  }
  if (mode.systemPromptFile) {
    const text = fs.readFileSync(expandHome(mode.systemPromptFile), "utf-8");
    if (text.trim()) return { text, mode: how };
  }
  return undefined;
}

/**
 * Shared ↑/↓ choice across every mode that has no pinned target. Starts at
 * the preset matching the active backend/model; an explicit /backend or
 * /model (which persist) makes it re-match on the next draw.
 */
class PresetSelector {
  private index = -1;
  private matched = false;

  constructor(
    private readonly presets: AgentPreset[],
    private readonly active: () => { backend: string | null; identity: Identity | null },
  ) {}

  get size(): number { return this.presets.length; }

  current(): AgentPreset | undefined {
    this.match();
    return this.index >= 0 ? this.presets[this.index] : undefined;
  }

  cycle(delta: -1 | 1): boolean {
    if (this.presets.length === 0) return false;
    this.match();
    const n = this.presets.length;
    this.index = this.index === -1 ? (delta > 0 ? 0 : n - 1) : (this.index + delta + n) % n;
    return true;
  }

  rematch(): void { this.matched = false; }

  /** The presets as the prompt picker (← then ↑/↓); cancel restores the pick. */
  picker(): ModePicker | undefined {
    if (this.presets.length === 0) return undefined;
    this.match();
    const before = this.index;
    return {
      cycle: (delta) => this.cycle(delta),
      cancel: () => { this.index = before; },
    };
  }

  private match(): void {
    if (this.matched) return;
    const { backend, identity } = this.active();
    if (!backend) return; // nothing active yet; try again on the next draw
    this.matched = true;
    let best = -1;
    let bestScore = 0;
    this.presets.forEach((preset, i) => {
      if ((preset.backend ?? backend) !== backend) return;
      if (preset.model && !modelMatches(identity?.name === backend ? identity : null, preset)) return;
      const score = 1 + (preset.backend ? 1 : 0) + (preset.model ? 2 : 0);
      if (score > bestScore) { best = i; bestScore = score; }
    });
    this.index = best;
  }
}

/**
 * Show an error the way a failed run shows one, so the shell's normal
 * end-of-turn path (re-entering the mode) runs.
 */
function refuse(bus: EventBus, message: string): void {
  bus.emit("agent:processing-start", {});
  bus.emit("agent:error", { message });
  bus.emit("agent:processing-done", {});
}

/** What a query of the `>>` prompt adds to the shared submit path: the second
 *  model and the display names of both, for compare:turn. */
interface CompareSubmit {
  id: string;
  provider: string;
  firstName: string;
  secondName: string;
}

/** Register one input mode per configured trigger. */
export function registerAgentModes(
  bus: EventBus,
  modes: ResolvedAgentMode[],
  deps: AgentModeDeps = {},
): AgentModeRegistration {
  const presets = deps.presets ?? [];
  const call = deps.call;
  const compareSetting = deps.compare ?? false;
  const switchTimeoutMs = deps.modelSwitchTimeoutMs ?? 8000;
  const registered: InputModeConfig[] = [];
  /** The card of each key that opens a mode: its trigger, and its aliases. */
  const cards = new Map<string, (columns: number, opts?: { full?: boolean }) => string[]>();

  // Every lasting listener goes through `on`, so dispose() can take it back.
  const offs: Array<() => void> = [];
  const on: EventBus["on"] = (event, fn) => {
    bus.on(event, fn);
    offs.push(() => bus.off(event, fn));
  };

  const memory: AgentModeMemory = deps.memory
    ?? { identity: null, identities: new Map(), home: null, folders: new Map(), fresh: new Set() };
  if (deps.initialIdentity && !memory.identity) memory.identity = deps.initialIdentity;
  const identities = memory.identities;
  if (memory.identity && !identities.has(memory.identity.name)) identities.set(memory.identity.name, memory.identity);
  on("agent:info", (info) => {
    memory.identity = { name: info.name, model: info.model, provider: info.provider, label: info.label };
    identities.set(info.name, memory.identity);
  });

  const activeBackend = (): ActiveBackend | null =>
    (call?.("backend:active") as ActiveBackend | null | undefined) ?? null;

  /** The folder each backend's last query worked in (memory.folders, so a
   *  reload keeps it). Shared by every mode: the conversation belongs to the
   *  backend, not to the key that asked. Asked from another folder, that
   *  backend gets a new conversation — the one it holds is about files and
   *  paths you left behind. */
  const folders = memory.folders;

  // The backend you chose: the one agent-sh started on, or your last
  // /backend. A pinned mode (`"-": { "backend": "claude-code" }`) switches
  // away for its own queries only; a mode without a pin or preset pick goes
  // back here rather than answering on whatever the last pinned query left.
  const homeBackend = (): string | null => (memory.home ??= activeBackend()?.name ?? null);
  // A /backend that failed gives the home back to the one before.
  let homeBefore = memory.home;
  on("config:switch-backend", (e) => {
    if (e.persist === false) return;
    if (memory.home !== e.name) homeBefore = memory.home;
    memory.home = e.name;
  });
  on("config:switch-backend-failed", (e) => {
    if (memory.home === e.name) memory.home = homeBefore;
  });

  const listModels = (backend: string): ModelRef[] => listBackendModels(bus, call, backend);

  /** A model as the prompt names it (owner label, backend label, or id). */
  const modelName = (backend: string | undefined, model?: string, provider?: string, label?: string): string | undefined =>
    modelDisplayName(model, provider, backend, deps.modelLabels?.(), label);

  /** "name (model)", dimmed, like the default prompt info. */
  const describe = (backend: string | undefined, model?: string, provider?: string): string | undefined => {
    if (!backend && !model) return undefined;
    const name = backend ?? activeBackend()?.name ?? "";
    const own = model ? undefined : identities.get(name);
    const listed = model
      ? listModels(name).find((m) => m.id === model && (!provider || m.provider === provider))
      : undefined;
    const shown = modelName(
      name,
      model ?? own?.model,
      model ? provider : own?.provider,
      model ? listed?.label : own?.label,
    );
    return `${p.dim}${name}${shown ? ` (${shown})` : ""}${p.reset}`;
  };

  const selector = new PresetSelector(presets, () => ({
    backend: activeBackend()?.name ?? null,
    identity: memory.identity,
  }));
  // A persisting /backend or /model is the user picking by hand; presets
  // switch with persist:false and leave the selection alone.
  on("config:switch-backend", (e) => { if (e.persist !== false) selector.rematch(); });
  on("config:switch-backend-failed", () => selector.rematch());
  on("config:switch-model", (e) => { if (e.persist !== false) selector.rematch(); });

  /** Ask the backend for a model and wait until it confirms (pi switches asynchronously). */
  const switchModel = (target: Target): Promise<string | null> => {
    if (!target.model) return Promise.resolve(null);
    if (modelMatches(memory.identity, target)) return Promise.resolve(null);

    // ash's switch needs the provider; pi and claude-code resolve a bare id
    // themselves (and pi's model list is async, so the sync pipe can't ask it).
    let provider = target.provider ?? "";
    if (!provider && activeBackend()?.name === "ash") {
      const listed = bus.emitPipe("config:get-models", { models: [], active: null });
      const hits = Array.isArray(listed?.models) ? listed.models.filter((m) => m.id === target.model) : [];
      if (hits.length === 1) provider = hits[0]!.provider;
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (error: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        bus.off("agent:info", onInfo);
        bus.off("ui:error", onError);
        resolve(error);
      };
      const onInfo = (info: Identity) => { if (modelMatches(info, target)) finish(null); };
      const onError = (e: { message: string }) => finish(e.message);
      const timer = setTimeout(
        () => finish(`model ${target.model} was not confirmed within ${Math.round(switchTimeoutMs / 1000)}s`),
        switchTimeoutMs,
      );
      bus.on("agent:info", onInfo);
      bus.on("ui:error", onError);
      bus.emit("config:switch-model", { id: target.model!, provider, persist: false });
    });
  };

  for (const mode of modes) {
    if (mode.provider && !mode.model) {
      bus.emit("ui:error", {
        message: `agentModes["${mode.trigger}"]: provider "${mode.provider}" has no model; set model too.`,
      });
    }
    if (mode.preset && !presets.some((p) => p.label === mode.preset)) {
      bus.emit("ui:error", {
        message: `agentModes["${mode.trigger}"]: no agentPresets entry is labelled "${mode.preset}".`,
      });
    }

    const pinned = pinnedTarget(mode, presets);
    /** The colour this key asked for, as the terminal draws it: unset when
     *  it asked for none, and then everything wears the opened key's own. */
    const ownColour = mode.color ? parseColour(mode.color) : undefined;
    /** This mode's switches, changed with ← in the prompt: while the picker
     *  is open they live here, and when it closes keeping them they are
     *  saved to settings.json (`agentModes`, see agent-modes:save). The
     *  access level (read-write, read-only, jailed, terminal-only) is these
     *  three; `thinking` is the level the key picked, unset: the backend's;
     *  `agent` the Claude Code agent the key runs as, unset: none. */
    const state = {
      readOnly: mode.readOnly, jail: mode.jail, terminalOnly: mode.terminalOnly,
      history: mode.history,
      thinking: mode.thinking,
      agent: mode.agent,
      web: mode.jailOptions.web ?? JAIL_WEB_DEFAULT,
    };
    /** The next query runs jailed (read-only and terminal-only win). */
    const jailedNow = (): boolean => state.jail && !state.readOnly && !state.terminalOnly;
    /** The model picked in this mode's prompt (← then ↑/↓) and the backend
     *  it was picked on: it answers this mode's queries there, and the
     *  picker saves it to settings.json when it closes keeping it. */
    let picked: (ModelRef & { backend: string }) | null = null;
    /** Who the mode asks, before the fallback: its pin, the preset picked
     *  with ↑/↓, or your backend. */
    const chosenTarget = (): Target | undefined => {
      if (pinned) return pinned;
      const pick = selector.current();
      if (pick) return pick;
      const backend = call ? homeBackend() : null;
      return backend ? { backend } : undefined;
    };
    /** Where the next query goes: the chosen backend, or ash in its place
     *  when the chosen one cannot enforce what this mode needs. `missing`
     *  without `from`: no backend can, and the query is refused. */
    const route = (): Route => {
      const chosen = chosenTarget();
      const r = routeQuery(call, chosen?.backend ?? activeBackend()?.name, modeNeeds({ ...mode, ...state }));
      let target: Target | undefined = r.from ? { backend: r.backend } : chosen;
      if (picked && picked.backend === r.backend) {
        target = { ...target, backend: target?.backend, model: picked.id, provider: picked.provider };
      }
      return { ...r, target };
    };
    const target = (): Target | undefined => route().target;
    /** The thinking levels of the backend that would answer this mode's
     *  queries, and the level it is on: undefined when it has none, or when
     *  the queries go elsewhere (another backend's levels do not apply). */
    const thinkingNow = (): { level: string; levels: string[]; perQuery?: boolean } | null => {
      const backend = route().backend;
      const active = activeBackend()?.name;
      const registered = backend
        ? (call?.("backend:thinking", backend) as { level: string; levels: string[]; supported: boolean; perQuery?: boolean } | null | undefined)
        : undefined;
      const info = backend && backend !== active
        ? registered
        : registered ?? bus.emitPipe("config:get-thinking", { level: "off", levels: [], supported: false });
      if (!info?.supported || !Array.isArray(info.levels) || info.levels.length === 0) return null;
      return {
        level: info.level,
        levels: info.levels,
        perQuery: info.perQuery === true || backend === FALLBACK_BACKEND,
      };
    };
    if (!pinned) {
      // A mode that follows your backend drops its pick when you choose a
      // backend or model by hand (/backend, /model persist; modes do not).
      const drop = (e: { persist?: boolean }) => { if (e.persist !== false) picked = null; };
      on("config:switch-backend", drop);
      on("config:switch-model", drop);
    }

    /** The models of the backend this mode's queries go to. */
    const modelPicker = (): ModePicker | undefined => {
      const r = route();
      const backend = r.backend;
      if (!backend) return undefined;
      const models = listModels(backend);
      if (models.length === 0) return undefined;
      const own = identities.get(backend);
      const current: Target = r.target?.model
        ? { model: r.target.model, provider: r.target.provider }
        : { model: own?.model, provider: own?.provider };
      const start = models.findIndex((m) => modelMatches({ name: backend, model: m.id, provider: m.provider }, current));
      let index = start;
      const before = picked;
      /** The models a search left (all without one), as indexes into `models`. */
      let shown = models.map((_, i) => i);
      let query = "";
      const nameOf = (m: ModelRef): string => modelName(backend, m.id, m.provider, m.label) ?? m.id;
      const pick = (i: number) => {
        index = i;
        picked = { ...models[i]!, backend };
      };
      return {
        cycle(delta) {
          const n = shown.length;
          if (n === 0) return false;
          const at = shown.indexOf(index);
          const next = shown[at === -1 ? (delta > 0 ? 0 : n - 1) : (at + delta + n) % n]!;
          if (next === index) return false;
          pick(next);
          return true;
        },
        cancel() { picked = before; index = start; },
        search(q) {
          query = q.toLowerCase();
          shown = models.flatMap((m, i) =>
            [m.id, m.provider ?? "", nameOf(m), `${m.provider}/${m.id}`].some((s) => s.toLowerCase().includes(query)) ? [i] : []);
          if (shown.length > 0 && !shown.includes(index)) pick(shown[0]!);
          return true;
        },
        choices: () => shown.map((i) => {
          const m = models[i]!;
          const name = nameOf(m);
          const at = query ? name.toLowerCase().indexOf(query) : -1;
          return {
            name,
            // What the name does not say already: the provider, the model id.
            description: [m.provider ?? "", m.id].filter((s) => s && !name.includes(s)).join(" · "),
            selected: i === index,
            ...(at >= 0 ? { match: [at, at + query.length] as [number, number] } : {}),
          };
        }),
      };
    };

    /** The instructions a mode without its own gets: the terminal helper,
     *  or the explainer when it is terminal-only; none with history off or
     *  an agent (the agent brings its own instructions). */
    const builtinPrompt = (): { name: string; text: string } | undefined => {
      if (!state.history || state.agent) return undefined;
      return state.terminalOnly
        ? { name: "terminal explainer", text: TERMINAL_EXPLAINER_PROMPT }
        : { name: "terminal helper", text: TERMINAL_HELPER_PROMPT };
    };
    /** The history switch of this mode's last query: turning it over starts
     *  a new conversation (a folder agent should not carry terminal chatter). */
    let sentHistory: boolean | null = null;
    /** The terminal-only switch of that last query: an explainer's
     *  conversation is not an agent's, so a change starts afresh too. */
    let sentTerminalOnly: boolean | null = null;

    /** The access switch asks for something no backend here can hold, so
     *  queries are refused (the picker marks it with `!`). */
    const accessRefused = (): boolean => {
      const r = route();
      return !r.from && r.missing.some((need) => need === "readOnly" || need === "jail");
    };

    /** The access level these switches are now, as /settings keys names it. */
    const accessLevel = (s: typeof state): "rw" | "r" | "j" | "t" =>
      s.terminalOnly ? "t" : s.readOnly ? "r" : s.jail ? "j" : "rw";

    /** A set agent can take effect: the backend this mode's queries go to
     *  can run agents (the `agent` capability), and the access is rw or j
     *  (r and t refuse an agent run, as submit does). */
    const agentTakesEffect = (): boolean => {
      const access = accessLevel(state);
      if (access !== "rw" && access !== "j") return false;
      const backend = route().backend;
      if (!backend || !call) return false;
      const caps = call("backend:capabilities", backend) as BackendCapabilities | null | undefined;
      return caps?.agent === true;
    };
    /** The agent segment shows while an agent can take effect, and whenever
     *  one is set, so a key can always be set back to none. */
    const agentShows = (): boolean => state.agent !== undefined || agentTakesEffect();
    /** A set agent that cannot take effect (the backend cannot run agents,
     *  or the access is r or t): the segment is drawn muted. */
    const agentMuted = (): boolean => state.agent !== undefined && !agentTakesEffect();
    /** The agents the segment steps through: none, then the backend's own
     *  list (backend:agents), then any agent a key of this registration
     *  names that the list lacks, without duplicates. */
    const agentChoices = (): (string | undefined)[] => {
      const out: (string | undefined)[] = [undefined];
      const backend = route().backend;
      const listed = backend ? call?.("backend:agents", backend) : undefined;
      if (Array.isArray(listed)) {
        for (const name of listed) {
          if (typeof name === "string" && name && !out.includes(name)) out.push(name);
        }
      }
      for (const m of modes) {
        if (m.agent && !out.includes(m.agent)) out.push(m.agent);
      }
      return out;
    };

    const segmentText = (segment: Segment): string => {
      switch (segment) {
        case "h": return state.history ? "h:on" : "h:off";
        case "rw": return accessLevel(state);
        case "w": return state.web ? "w:on" : "w:off";
        case "agent": return `agent:${state.agent ?? "none"}`;
        case "think": return `think:${state.thinking ?? thinkingNow()?.level ?? "off"}`;
        default: return "";
      }
    };

    /** The mode card's lines for a jail: its web, and what else it reaches.
     *  A backend other than ash runs whole in the jail, so with web off it
     *  reaches its own API through agent-sh's proxy (ash asks from outside). */
    const jailRows = (backend: string | undefined): Array<[string, string]> => {
      const status = call?.("sandbox:jail-status") as { available: boolean; web: "pasta" | "host" } | null | undefined;
      const o = mode.jailOptions;
      const nix = o.nix !== false;
      const rows: Array<[string, string]> = [[
        "web",
        !state.web
          ? nix
            ? "off — loopback only (nix still downloads through its daemon)"
            : "off — no network, and no nix daemon"
          : status && status.web === "host"
            ? "on — shares this machine's network (pasta is not installed): its services are reachable"
            : "on — the internet; nothing on this machine is reachable",
      ]];
      if (!state.web && backend && backend !== "ash") rows.push(["api", `${backend} still reaches its own API, through a proxy`]);
      const missing = (p: string) => !fs.existsSync(path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())));
      const list = (paths: string[] | undefined) =>
        (paths ?? []).map((p) => (missing(p) ? `${p} (missing, left out)` : p)).join(", ");
      if (o.rw?.length) rows.push(["writable", `the project, ${list(o.rw)}`]);
      if (o.ro?.length) rows.push(["readable", list(o.ro)]);
      if (!nix) rows.push(["nix", "off — no nix daemon in the jail"]);
      if (o.kvm === false) rows.push(["kvm", "off — no /dev/kvm, no VMs"]);
      return rows;
    };

    /** The card names the mode as opened with `key`: an alias shows its own
     *  sign. `full` lists every line of its instructions, for `/<key> print`. */
    const modeCard = (columns: number, key: string = mode.trigger, opts: { full?: boolean } = {}): string[] => {
      const width = Math.max(40, Math.min(columns, 80));
      /** The room a row's value has inside the box (see renderBoxFrame). */
      const room = width - CARD_FRAME_WIDTH - CARD_LABEL_WIDTH;
      const r = route();
      const chosen = r.target;
      const backend = r.backend;
      const own = backend ? identities.get(backend) : undefined;
      const chosenRef = chosen?.model && backend
        ? listModels(backend).find((m) => m.id === chosen.model && (!chosen.provider || m.provider === chosen.provider))
        : undefined;
      const model = chosen?.model
        ? modelName(backend, chosen.model, chosen.provider, chosenRef?.label)
        : modelName(backend, own?.model, own?.provider, own?.label);
      const refused = accessRefused() ? ` — ${backend ?? "this backend"} cannot enforce it, queries are refused` : "";
      const access = state.terminalOnly
        ? "terminal only: no tools, answers from your terminal"
        : state.readOnly
          ? `read-only${refused}`
          : state.jail
            ? `jailed — files change only in this project${refused}`
            : "read-write";
      const shownBackend = r.from
        ? `${backend} — ${r.from} cannot enforce ${needList(r.missing)}`
        : `${backend ?? "none yet"}${chosen?.label ? ` (preset ${chosen.label})` : ""}`;
      const think = thinkingNow();
      /** The agent row's value: the name, or none; when a set agent cannot
       *  take effect, why after the name (the access refusal first, as at
       *  submit). */
      const agentRow = (): string => {
        if (!state.agent) return "none — Claude Code's own main agent";
        const level = accessLevel(state);
        if (level === "r" || level === "t") {
          return `${state.agent} — needs rw or j access, queries are refused`;
        }
        if (!agentTakesEffect()) {
          return `${state.agent} — ${backend ?? "this backend"} cannot run agents, queries are refused`;
        }
        return state.agent;
      };
      const rows: Array<[string, string]> = [
        ["backend", shownBackend],
        // The bridge leaves --model out of agent runs, so the agent file's
        // model applies, not the backend's.
        ["model", state.agent ? `the agent's own (${state.agent})` : model ?? "the backend's current model"],
        ...(agentShows() ? [["agent", agentRow()] as [string, string]] : []),
        ...(think
          ? [["thinking", state.thinking ?? `${think.level} (the backend's)`] as [string, string]]
          : []),
        ["access", access],
        ...(jailedNow() ? jailRows(backend) : []),
        ["history", state.history
          ? "on — your recent commands and output reach the agent"
          : "off — folder agent, no terminal history"],
        ["shares", mode.share ? "yes" : "no"],
        // The swatch is drawn in the colour the mode wears, so the row shows
        // what the setting looks like; the rest is what it says.
        ["colour", `${modeColour({ color: ownColour }, key)}■${p.reset} ${
          mode.color ?? `${defaultColourName(key)} (the key's own)`}`],
        // Every key that opens it, so `/<key> print` names the aliases too.
        ...(mode.aliases.length > 0
          ? [[`keys`, `${mode.trigger}, also ${mode.aliases.join(" ")}`] as [string, string]]
          : []),
      ];
      /** A row of the card: its label, then its value. `full` keeps the whole
       *  value: one wider than the room wraps at word ends, the rest of it on
       *  the rows below, lined up under the value. */
      const row = (label: string, value: string): string[] => {
        const head = `${p.dim}${label.padEnd(CARD_LABEL_WIDTH - 1)}${p.reset} `;
        const [first = "", ...rest] = opts.full ? wrapLine(value, room) : [value];
        return [`${head}${first}`, ...rest.map((piece) => `${" ".repeat(CARD_LABEL_WIDTH)}${piece}`)];
      };
      const content = rows.flatMap(([label, value]) => row(label, value));

      let instructions: string[];
      try {
        const own = loadSystemPrompt(mode);
        const builtin = builtinPrompt();
        instructions = own
          ? [`${own.mode === "replace" ? "replaces" : "adds to"} the backend's own:`, ...own.text.trim().split("\n")]
          : builtin
            ? [`${builtin.name}, added to the backend's own:`, ...builtin.text.split("\n")]
            : state.agent
              ? [`the agent's own (${state.agent})`]
              : ["the backend's own (CLAUDE.md, AGENTS.md, skills)"];
      } catch (err) {
        instructions = [`cannot read systemPromptFile: ${err instanceof Error ? err.message : String(err)}`];
      }
      const shown = opts.full ? [...instructions] : instructions.slice(0, CARD_INSTRUCTION_LINES);
      if (instructions.length > shown.length) shown.push(`… ${instructions.length - shown.length} more lines`);
      if (opts.full) {
        // Nothing is cut away here: every line wraps to the room, one row per piece.
        shown.flatMap((line) => wrapLine(`${p.dim}${line}${p.reset}`, room))
          .forEach((piece, i) => content.push(i === 0
            ? `${p.dim}${"prompt".padEnd(CARD_LABEL_WIDTH - 1)}${p.reset} ${piece}`
            : `${" ".repeat(CARD_LABEL_WIDTH)}${piece}`));
      } else {
        content.push(`${p.dim}${"prompt".padEnd(CARD_LABEL_WIDTH - 1)}${p.reset} ${shown[0]}`);
        for (const line of shown.slice(1)) content.push(`${" ".repeat(CARD_LABEL_WIDTH)}${p.dim}${line}${p.reset}`);
      }

      return renderBoxFrame(content, {
        width,
        title: ` ${mode.label} ${styledIcon(modePromptIcon(mode, key), key, modeColour({ color: ownColour }, key))} `,
        titleRight: " ← ↑↓ to change ",
      });
    };

    // The card of every key that opens this mode, for `/<key> print`.
    for (const opened of [mode.trigger, ...mode.aliases]) {
      cards.set(opened, (columns, opts) => modeCard(columns, opened, opts));
    }

    /** ← in the prompt: the thinking level right of the model (or preset),
     *  the agent and h and rw left of it; ←/→ pick one, ↑/↓ change it, Esc
     *  restores them all, Enter prints the card. Closing with the picks
     *  kept saves the ones that changed. */
    const segmentPicker = (key?: string): ModePicker => {
      const main = !pinned && presets.length > 0 ? selector.picker() : modelPicker();
      const before = { ...state };
      const pickedBefore = picked;
      /** The preset ↑/↓ steps in a mode that follows your backend, undefined
       *  when it has none (a pinned mode steps the models instead). */
      const presetNow = (): string | undefined =>
        pinned || presets.length === 0 ? undefined : selector.current()?.label;
      const presetBefore = presetNow();
      /** The same model on the same backend (a search can remake a pick). */
      const samePick = (a: typeof picked, b: typeof picked): boolean =>
        a === b || (a !== null && b !== null
          && a.backend === b.backend && a.id === b.id && a.provider === b.provider);
      /** The thinking level is the switch ← reaches first (rightmost), when
       *  the backend this mode asks has any: the first ← focuses it. */
      const withThink = thinkingNow() !== null;
      let focus: Segment = withThink ? "think" : "model";
      /** The agents the agent segment steps through, as the picker opened
       *  (like the model list: a backend switched mid-pick lists again the
       *  next time). */
      const agents = agentChoices();
      /** The search typed on the agent segment, and the indexes of the
       *  agents it left (all of them while it is empty). */
      let agentQuery = "";
      let agentShown = agents.map((_, i) => i);
      // w (the jail's web) sits right of rw while that shows j; the agent
      // left of the model; the thinking level right of it. The agent segment
      // stays while it is focused, so setting a muted agent back to none
      // does not pull the switch out from under the focus.
      const order = (): Segment[] => [
        "h", "rw", ...(jailedNow() ? ["w" as const] : []),
        ...(agentShows() || focus === "agent" ? ["agent" as const] : []),
        "model",
        ...(withThink ? ["think" as const] : []),
      ];
      return {
        cycle(delta) {
          switch (focus) {
            case "model": return main?.cycle(delta) ?? false;
            case "agent": {
              // ↑/↓ step the search's matches when one is typed, else every
              // agent; none is the first entry and wraps around.
              const n = agentShown.length;
              if (n === 0) return false;
              const index = agents.indexOf(state.agent);
              const at = agentShown.indexOf(index);
              const next = agentShown[at === -1
                ? (delta > 0 ? 0 : n - 1)
                : (at + delta + n) % n]!;
              if (next === index) return false;
              state.agent = agents[next];
              return true;
            }
            case "think": {
              const now = thinkingNow();
              const levels = now?.levels ?? [];
              if (!now || levels.length === 0) return false;
              const current = state.thinking ?? now.level;
              const at = levels.indexOf(current);
              const next = levels[at === -1
                ? (delta > 0 ? 0 : levels.length - 1)
                : (at + delta + levels.length) % levels.length]!;
              if (next === current) return false;
              state.thinking = next;
              return true;
            }
            case "rw": {
              // rw → r → j (jailed) → t (terminal-only) → rw; ↑ goes the other way.
              const levels = ["rw", "r", "j", "t"] as const;
              const now = state.terminalOnly ? 3 : state.readOnly ? 1 : state.jail ? 2 : 0;
              const next = levels[(now + delta + levels.length) % levels.length];
              state.readOnly = next === "r";
              state.jail = next === "j";
              state.terminalOnly = next === "t";
              return true;
            }
            case "w":
              state.web = !state.web;
              return true;
            case "h":
              state.history = !state.history;
              return true;
          }
        },
        cancel() {
          Object.assign(state, before);
          main?.cancel();
        },
        /** Enter, → past the model or typing kept the picks: save the ones
         *  that changed to settings.json (key-setup writes them). Nothing
         *  changed, nothing written. */
        commit() {
          const patch: Partial<BusEvents["agent-modes:save"]> & { key: string } = { key: mode.trigger };
          const access = accessLevel(state);
          if (access !== accessLevel(before)) patch.access = access;
          if (state.history !== before.history) patch.history = state.history;
          if (state.thinking !== before.thinking) patch.thinking = state.thinking;
          // The agent's name, or "" for none (key-setup removes the setting).
          if (state.agent !== before.agent) patch.agent = state.agent ?? "";
          // The jail's web only means something while the mode is jailed.
          if (access === "j" && state.web !== before.web) patch.web = state.web;
          if (picked && !samePick(picked, pickedBefore)) {
            patch.model = { backend: picked.backend, id: picked.id, provider: picked.provider };
          }
          const preset = presetNow();
          if (preset && preset !== presetBefore) patch.preset = preset;
          if (Object.keys(patch).length > 1) bus.emit("agent-modes:save", patch);
        },
        segments: () => order()
          .filter((segment) => segment !== "model")
          .map((segment) => ({
            text: segmentText(segment),
            focused: segment === focus,
            ...(segment === "think" ? { after: true } : {}),
            ...(segment === "rw" && !state.terminalOnly && accessRefused() ? { muted: true } : {}),
            ...(segment === "agent" && agentMuted() ? { muted: true } : {}),
          })),
        /** Typing searches the focused model or agent segment; on any other
         *  segment it behaves as before (the key leaves the picker). */
        search: (query) => {
          if (focus === "model") return main?.search?.(query) === true;
          if (focus !== "agent") return false;
          // The way the model search filters: the first match is picked
          // unless the pick already matches; "" lists all again.
          agentQuery = query.toLowerCase();
          agentShown = agents.flatMap((name, i) =>
            (name ?? "none").toLowerCase().includes(agentQuery) ? [i] : []);
          const at = agents.indexOf(state.agent);
          if (agentShown.length > 0 && !agentShown.includes(at)) {
            state.agent = agents[agentShown[0]!];
          }
          return true;
        },
        choices: () => {
          if (focus === "model") return main?.choices?.() ?? [];
          if (focus !== "agent") return [];
          const at = agents.indexOf(state.agent);
          return agentShown.map((i) => {
            const name = agents[i] ?? "none";
            const match = agentQuery ? name.toLowerCase().indexOf(agentQuery) : -1;
            return {
              name,
              selected: i === at,
              ...(match >= 0 ? { match: [match, match + agentQuery.length] as [number, number] } : {}),
            };
          });
        },
        focus(delta) {
          const list = order();
          const next = list.indexOf(focus) + delta;
          if (next < 0 || next >= list.length) return false;
          focus = list[next]!;
          return true;
        },
        card: (columns) => modeCard(columns, key ?? mode.trigger),
        // The mode's own key, also when an alias opened it: the picks are
        // saved there too (commit).
        settings: () => `/settings keys ${mode.trigger}`,
      };
    };

    const submit = (query: string, b: EventBus, chosen: Target | undefined, compare?: CompareSubmit): void => {
      const active = activeBackend();
      let systemPrompt: { text: string; mode: "append" | "replace" } | undefined;
      try {
        systemPrompt = loadSystemPrompt(mode);
      } catch (err) {
        refuse(b, `${mode.label}: cannot read systemPromptFile: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      // An empty prompt file is no system prompt, so not a need either.
      const needs = modeNeeds({ ...mode, ...state, systemPrompt: systemPrompt?.text, systemPromptFile: undefined });

      // An agent brings its own instructions and tools, so it needs
      // read-write or jailed access, not read-only or terminal-only. The
      // compare prompt is always read-only, so it never runs an agent.
      if (!compare && state.agent && (state.readOnly || state.terminalOnly)) {
        refuse(b, `agent ${state.agent} needs rw or j access`);
        return;
      }

      if (active) {
        const missing = needs.filter((need) => active.capabilities[need] !== true);
        if (missing.length > 0) {
          const ashToo = active.name !== FALLBACK_BACKEND
            ? ` ${FALLBACK_BACKEND}, which could answer it instead, is not available here;`
            : "";
          refuse(b,
            `Mode "${mode.label}" needs ${needList(missing)}, which backend "${active.name}" cannot enforce — ` +
            `not sent, so it cannot run unrestricted.${ashToo} choose another backend for this key in /settings keys.`);
          return;
        }
      }

      // History on and no instructions of its own: the terminal helper (the
      // explainer when terminal-only), where the backend takes a system
      // prompt (a nicety, never a reason to refuse).
      const builtin = builtinPrompt();
      if (!systemPrompt && builtin && active?.capabilities.systemPrompt) {
        systemPrompt = { text: builtin.text, mode: "append" };
      }

      const run = () => {
        // A backend asked from another folder than last time starts afresh,
        // like one whose switches turned over. Shell-context then gives the
        // new conversation your recent commands (history on), so the reset is
        // all a fresh conversation needs.
        const asked = call?.("cwd");
        const folder = typeof asked === "string" && asked ? asked : undefined;
        const backend = activeBackend()?.name;
        const conversation = conversationKey(backend, state.agent);
        const was = backend ? folders.get(conversation) : undefined;
        // The first query to a conversation starts it: nothing to drop.
        const moved = folder !== undefined && was !== undefined && was !== folder;
        const switched = (sentHistory !== null && sentHistory !== state.history)
          || (sentTerminalOnly !== null && sentTerminalOnly !== state.terminalOnly);
        // `/new` was typed for it while another backend was the active one.
        const fresh = backend !== undefined && memory.fresh.delete(conversation);
        // One reset per query: a switch and a move leave one conversation behind.
        if (moved || switched || fresh) {
          b.emit("agent:reset-session", {
            reason: moved ? "folder" : switched ? "switch" : "new",
            agent: state.agent ?? "",
          });
        }
        if (moved) b.emit("ui:info", { message: `(new conversation in ${shownFolder(folder!)})` });
        if (backend && folder) folders.set(conversation, folder);
        sentHistory = state.history;
        sentTerminalOnly = state.terminalOnly;
        // A folder agent gets <cwd> but none of your shell commands.
        if (!state.history) call?.("shell:skip-history-once");
        // A backend that declares per-query thinking gets the key's level on
        // agent:submit. Others keep one level for their session instead.
        const think = thinkingNow();
        const perQuery = think?.perQuery === true;
        if (state.thinking && !perQuery && think && think.level !== state.thinking) {
          b.emit("config:set-thinking", { level: state.thinking, persist: false });
        }
        // The compare prompt asks a second model side by side: the view that
        // draws both answers takes the turn over from compare:turn.
        if (compare) b.emit("compare:turn", { query, first: compare.firstName, second: compare.secondName });
        // The compare prompt is always read-only (terminal-only when > is):
        // the second agent must not change files either.
        const readOnly = compare ? !state.terminalOnly : state.readOnly;
        b.emit("agent:submit", {
          query,
          // The mode's own trigger, also when an alias opened it: the
          // conversation is saved under the key that started it, and
          // agent:get-conversations lists it under that same key.
          key: mode.trigger,
          ...(!mode.share ? { share: false } : {}),
          ...(!state.history ? { history: false } : {}),
          ...(state.thinking && perQuery ? { thinking: state.thinking } : {}),
          ...(!compare && state.agent ? { agent: state.agent } : {}),
          ...(readOnly ? { readOnly: true } : {}),
          ...(state.terminalOnly ? { terminalOnly: true } : {}),
          ...(compare ? { compare: { id: compare.id, provider: compare.provider } } : {}),
          // Read-only too: the jail a backend may hold it with (pi and ACP
          // agents run whole in one, the project read-only).
          ...(jailedNow() || (readOnly && !state.terminalOnly) ? { jail: { ...mode.jailOptions, web: state.web } } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
        });
      };

      if (!chosen?.model) {
        run();
        return;
      }
      if (!call) {
        // No registry (tests, embedders): fire-and-forget like before.
        if (chosen.provider) {
          b.emit("config:switch-model", { id: chosen.model, provider: chosen.provider, persist: false });
        }
        run();
        return;
      }
      void switchModel(chosen).then((error) => {
        if (error) refuse(b, `${chosen.label ?? mode.label}: could not switch to ${chosen.model}: ${error}`);
        else run();
      });
    };

    /** The shared submit path: what both the `>` prompt and the `>>` prompt
     *  send. `compare` is set for the `>>` prompt — the second model and the
     *  display names for compare:turn. */
    const onSubmitQuery = (query: string, b: EventBus, compare?: CompareSubmit): void => {
      const asked = chosenTarget();
      if (asked?.label && !asked.backend && !asked.model) {
        refuse(b, `${mode.label}: no agentPresets entry is labelled "${asked.label}".`);
        return;
      }
      const r = route();
      const chosen = r.target;
      const active = activeBackend();
      if (!chosen?.backend || !call || active?.name === chosen.backend) {
        submit(query, b, chosen, compare);
        return;
      }
      const known = call("backend:names");
      if (Array.isArray(known) && !known.includes(chosen.backend)) {
        refuse(b,
          `${chosen.label ?? mode.label}: backend "${chosen.backend}" is not installed ` +
          `(available: ${known.join(", ") || "none"}).`);
        return;
      }
      b.emit("ui:info", {
        message: r.from
          ? `→ ${chosen.backend} (${r.from} cannot enforce ${needList(r.missing)})`
          : `→ ${chosen.label ?? chosen.backend}`,
      });
      void Promise.resolve(call("backend:activate", chosen.backend, { persist: false }))
        .then((ok) => {
          if (ok) submit(query, b, chosen, compare);
          else refuse(b, `${chosen.label ?? mode.label}: backend "${chosen.backend}" is not available.`);
        }, (err: unknown) => {
          refuse(b, `${chosen.label ?? mode.label}: ${err instanceof Error ? err.message : String(err)}`);
        });
    };

    const config: InputModeConfig = {
      id: modeId(mode.trigger),
      trigger: mode.trigger,
      ...(mode.aliases.length > 0 ? { aliases: mode.aliases } : {}),
      label: mode.label,
      promptIcon: mode.promptIcon,
      indicator: mode.indicator,
      ...(ownColour ? { color: ownColour } : {}),
      returnToSelf: true,
      /** Terminal-only modes answer and hand you back to the shell (with a
       *  command staged, if any) instead of opening again. */
      leaveAfterAnswer: () => state.terminalOnly,
      shellEscape: true,
      // `>` typed first into the empty `>` prompt opens the compare prompt.
      ...(mode.trigger === ">" && compareSetting !== false
        ? { firstKeyOpens: { key: ">", mode: COMPARE_MODE_ID } }
        : {}),
      onSubmit(query, b) {
        onSubmitQuery(query, b);
      },
    };

    // Read-only can be switched with ←: the ○/● indicator follows it, unless
    // settings chose an indicator for the mode.
    Object.defineProperty(config, "indicator", {
      enumerable: true,
      get: () => mode.indicatorSet ? mode.indicator : accessIndicator(state.readOnly || state.terminalOnly, state.jail),
    });
    config.picker = segmentPicker;

    /** Esc on an empty prompt: the earlier prompts of the conversation this
     *  mode's queries go to — only while that backend is the active one,
     *  since only it holds a conversation. */
    const ownConversation = (): boolean => {
      const backend = route().backend;
      const active = activeBackend()?.name;
      return !backend || !active || backend === active;
    };
    config.rewindPoints = () => {
      if (!ownConversation()) return [];
      const { prompts } = bus.emitPipe("agent:get-prompts", {
        prompts: [],
        ...(state.agent ? { agent: state.agent } : {}),
      });
      return Array.isArray(prompts) ? prompts : [];
    };
    config.rewind = (id) => {
      if (!ownConversation()) return false;
      bus.emit("agent:rewind", { id, ...(state.agent ? { agent: state.agent } : {}) });
      return true;
    };
    /** `/new`: the backend this mode asks forgets its conversation. Only the
     *  active backend hears a reset; another one gets it with its next query. */
    config.newConversation = () => {
      const backend = route().backend;
      const conversation = conversationKey(backend, state.agent);
      if (ownConversation() || !backend) {
        bus.emit("agent:reset-session", { reason: "new", agent: state.agent ?? "" });
      } else memory.fresh.add(conversation);
    };
    /** The quest tree (Esc shows it): only while this mode's backend is the
     *  active one, and only when it answers agent:get-quests (ash) — an
     *  unanswered pipe keeps its empty list, and that means no quests. */
    config.quests = () => {
      if (!ownConversation()) return undefined;
      const { quests } = bus.emitPipe("agent:get-quests", { quests: [] });
      return Array.isArray(quests) && quests.length > 0 ? quests : undefined;
    };
    config.questStart = (fromPromptId) => {
      if (!ownConversation()) return false;
      bus.emit("agent:quest-start", { fromPromptId });
      return true;
    };
    config.questSwitch = (id, summary) => {
      if (!ownConversation()) return false;
      bus.emit("agent:quest-switch", { id, ...(summary ? { summary: true } : {}) });
      return true;
    };
    /** The saved conversations of this folder this mode's key started (Esc
     *  on a fresh prompt lists them, the tree's last row opens the same
     *  list): only while this mode's backend is the active one, and only
     *  when it answers agent:get-conversations (ash) — an unanswered pipe
     *  keeps its empty list, and that means none saved. The key is the
     *  mode's own trigger, the one agent:submit sends. */
    config.conversations = () => {
      if (!ownConversation()) return undefined;
      const { conversations } = bus.emitPipe("agent:get-conversations", { key: mode.trigger, conversations: [] });
      return Array.isArray(conversations) ? conversations : undefined;
    };
    config.resumeConversation = (id) => {
      if (!ownConversation()) return false;
      bus.emit("agent:resume-conversation", { id });
      return true;
    };

    /** Answering on ash in place of a backend that cannot enforce the mode:
     *  the prompt names ash and its model. */
    const fallbackInfo = (): string | undefined => {
      const r = route();
      return r.from ? describe(r.backend, r.target?.model, r.target?.provider) : undefined;
    };
    if (!pinned && presets.length > 0) {
      config.onArrow = (delta) => selector.cycle(delta);
      config.promptInfo = () => {
        const preset = selector.current();
        return fallbackInfo() ?? (preset
          ? `${modeColour({ color: ownColour }, mode.trigger)}${preset.label}${p.reset}${p.dim} ↕${p.reset}`
          : undefined);
      };
    } else if (pinned?.label) {
      config.promptInfo = () => {
        const r = route();
        if (r.from) return fallbackInfo();
        const shown = r.target?.model && picked
          ? modelName(r.backend, r.target.model, r.target.provider, picked.label)
          : undefined;
        return `${p.dim}${pinned.label}${shown ? ` (${shown})` : ""}${p.reset}`;
      };
    } else if (pinned) {
      // Name where the query goes, not the backend that happens to be active.
      config.promptInfo = () => {
        const r = route();
        return describe(r.backend, r.target?.model, r.target?.provider);
      };
    } else if (call) {
      config.promptInfo = () => {
        const r = route();
        if (!r.backend) return undefined;
        if (r.target?.model) return describe(r.backend, r.target.model, r.target.provider);
        return r.backend !== activeBackend()?.name ? describe(r.backend) : undefined;
      };
    }

    bus.emit("input-mode:register", config);
    registered.push(config);

    // ── The compare prompt (`>>`) ──────────────────────────────────
    // A second model asked side by side, opened by typing `>` first into the
    // empty `>` prompt. It shares everything above — the route, the live
    // state, the submit path — and adds the second model.
    if (mode.trigger === ">" && compareSetting !== false) {
      /** The second model picked with ← in the `>>` prompt; saved to
       *  agentModes[">>"] when the picker closes keeping it. */
      let comparePicked: ModelRef | null = null;

      /** The first agent's model, as the `>` prompt would ask it. */
      const firstModel = (): ModelRef | null => {
        const r = route();
        const own = r.backend ? identities.get(r.backend) : undefined;
        const id = r.target?.model ?? own?.model;
        if (!id || !r.backend) return null;
        const provider = r.target?.provider ?? own?.provider ?? "";
        const listed = listModels(r.backend).find((m) => m.id === id && (!provider || m.provider === provider));
        return {
          id,
          provider,
          label: listed?.label ?? (id === own?.model ? own?.label : undefined),
          reasoningLevels: listed?.reasoningLevels,
        };
      };

      /** The second model: the ← pick, the settings entry, or the first ash
       *  model that is not the first agent's (nothing is saved until the
       *  user picks one). */
      const secondModel = (): ModelRef | null => {
        if (comparePicked) return comparePicked;
        if (compareSetting && compareSetting.model) {
          return { id: compareSetting.model, provider: compareSetting.provider ?? "" };
        }
        const first = firstModel();
        return listModels(FALLBACK_BACKEND).find((m) =>
          !first || m.id !== first.id || (first.provider !== "" && m.provider !== first.provider)) ?? null;
      };

      /** The second model with its provider resolved: a provider missing in
       *  the entry is found by the model's id, as switchModel does it. */
      const resolvedSecond = (): ModelRef | null => {
        const second = secondModel();
        if (!second) return null;
        const hits = listModels(FALLBACK_BACKEND).filter((m) =>
          m.id === second.id && (!second.provider || m.provider === second.provider));
        return hits.length === 1 ? { ...second, ...hits[0]! } : second;
      };

      /** The display names of both models, for the prompt and compare:turn. */
      const bothNames = (): { first: string; second: string } | null => {
        const r = route();
        const second = resolvedSecond();
        if (!r.backend || !second) return null;
        const first = firstModel();
        const firstName = first ? modelName(r.backend, first.id, first.provider, first.label) ?? first.id : undefined;
        const secondName = modelName(FALLBACK_BACKEND, second.id, second.provider, second.label) ?? second.id;
        return { first: firstName ?? "?", second: secondName };
      };

      /** ← in the `>>` prompt: the second model only. ↑/↓ step through ash's
       *  models, typing searches, Esc undoes, Enter or typing keeps and saves
       *  through agent-modes:save with the key ">>". No other switches:
       *  thinking level, history and access are those of `>`. */
      const comparePicker = (): ModePicker | undefined => {
        const models = listModels(FALLBACK_BACKEND);
        if (models.length === 0) return undefined;
        const current = secondModel();
        const start = current
          ? models.findIndex((m) => m.id === current.id && (!current.provider || m.provider === current.provider))
          : -1;
        let index = start;
        const before = comparePicked;
        let shown = models.map((_, i) => i);
        let query = "";
        const nameOf = (m: ModelRef): string => modelName(FALLBACK_BACKEND, m.id, m.provider, m.label) ?? m.id;
        const pick = (i: number) => {
          index = i;
          comparePicked = { ...models[i]! };
        };
        return {
          cycle(delta) {
            const n = shown.length;
            if (n === 0) return false;
            const at = shown.indexOf(index);
            const next = shown[at === -1 ? (delta > 0 ? 0 : n - 1) : (at + delta + n) % n]!;
            if (next === index) return false;
            pick(next);
            return true;
          },
          cancel() { comparePicked = before; index = start; },
          commit() {
            if (comparePicked && (comparePicked !== before)
              && (before === null || comparePicked.id !== before.id || comparePicked.provider !== before.provider)) {
              bus.emit("agent-modes:save", {
                key: COMPARE_KEY,
                model: { backend: FALLBACK_BACKEND, id: comparePicked.id, provider: comparePicked.provider },
              });
            }
          },
          search(q) {
            query = q.toLowerCase();
            shown = models.flatMap((m, i) =>
              [m.id, m.provider ?? "", nameOf(m), `${m.provider}/${m.id}`].some((s) => s.toLowerCase().includes(query)) ? [i] : []);
            if (shown.length > 0 && !shown.includes(index)) pick(shown[0]!);
            return true;
          },
          choices: () => shown.map((i) => {
            const m = models[i]!;
            const name = nameOf(m);
            const at = query ? name.toLowerCase().indexOf(query) : -1;
            return {
              name,
              description: [m.provider ?? "", m.id].filter((s) => s && !name.includes(s)).join(" · "),
              selected: i === index,
              ...(at >= 0 ? { match: [at, at + query.length] as [number, number] } : {}),
            };
          }),
          card: (columns) => {
            const names = bothNames();
            const width = Math.max(40, Math.min(columns, 80));
            const room = width - CARD_FRAME_WIDTH - CARD_LABEL_WIDTH;
            const rows: Array<[string, string]> = [
              ["first", names?.first ?? "?"],
              ["second", names?.second ?? "none — pick one with ↑/↓"],
              ["access", "both read-only — neither agent changes files"],
              ["backend", FALLBACK_BACKEND],
            ];
            const content = rows.flatMap(([label, value]) => {
              const head = `${p.dim}${label.padEnd(CARD_LABEL_WIDTH - 1)}${p.reset} `;
              const [first = "", ...rest] = wrapLine(value, room);
              return [`${head}${first}`, ...rest.map((piece) => `${" ".repeat(CARD_LABEL_WIDTH)}${piece}`)];
            });
            return renderBoxFrame(content, {
              width,
              title: ` compare ${styledIcon(mode.promptIcon + mode.promptIcon, ">", modeColour({ color: ownColour }, ">"))} `,
              titleRight: " ← ↑↓ to change ",
            });
          },
        };
      };

      /** The compare prompt's own submit: only on ash, for both agents, with
       *  a second model to ask. Everything else goes through the shared path. */
      const compareSubmit = (query: string, b: EventBus): void => {
        const r = route();
        if (r.backend !== FALLBACK_BACKEND) {
          refuse(b, `>> asks two ${FALLBACK_BACKEND} models, but > asks ${r.backend ?? "no backend yet"}. ` +
            `/settings keys > backend ${FALLBACK_BACKEND} changes that.`);
          return;
        }
        const second = resolvedSecond();
        if (!second) {
          refuse(b, `>> needs a second ${FALLBACK_BACKEND} model, and ${FALLBACK_BACKEND} lists only one. ` +
            `Add another to a provider's "models" in settings.json.`);
          return;
        }
        // A saved model that ash no longer offers is an error, not a silent
        // other model.
        const offered = listModels(FALLBACK_BACKEND)
          .some((m) => m.id === second.id && (!second.provider || m.provider === second.provider));
        if (!offered) {
          refuse(b, `>> model ${second.id} is no longer offered by ${FALLBACK_BACKEND}; pick another with ← in the >> prompt.`);
          return;
        }
        const names = bothNames();
        onSubmitQuery(query, b, {
          id: second.id,
          provider: second.provider,
          firstName: names?.first ?? "?",
          secondName: names?.second ?? second.id,
        });
      };

      const compareConfig: InputModeConfig = {
        id: COMPARE_MODE_ID,
        // Two characters: never a single keystroke at the shell prompt, so
        // this trigger opens nothing by itself — only `>` inside the `>`
        // prompt opens it (firstKeyOpens on the `>` mode).
        trigger: COMPARE_KEY,
        label: "compare",
        // The sign of `>` twice, in its colour.
        promptIcon: mode.promptIcon + mode.promptIcon,
        // Read-only whatever `>` may do.
        indicator: mode.indicatorSet ? mode.indicator : accessIndicator(true, false),
        ...(ownColour ? { color: ownColour } : {}),
        returnToSelf: true,
        leaveAfterAnswer: () => state.terminalOnly,
        shellEscape: true,
        // Backspace on the empty prompt goes back to `>`, ending the comparison.
        emptyBackspace: { mode: modeId(">"), event: "agent:compare-end" },
        // Esc on the empty prompt just leaves: no earlier prompts, no tree.
        plainEscape: true,
        // Text typed while both agents work waits as the next question.
        queueNotSteer: true,
        onSubmit: compareSubmit,
        picker: comparePicker,
        promptInfo: () => {
          const names = bothNames();
          const r = route();
          if (!r.backend || !names) return undefined;
          return `${p.dim}${r.backend} (${names.first} + ${names.second})${p.reset}`;
        },
        newConversation: () => {
          const backend = route().backend;
          const active = activeBackend()?.name;
          const conversation = conversationKey(backend, state.agent);
          if (!backend || !active || backend === active) {
            bus.emit("agent:reset-session", { reason: "new", agent: state.agent ?? "" });
          } else memory.fresh.add(conversation);
        },
      };

      bus.emit("input-mode:register", compareConfig);
      registered.push(compareConfig);
    }
  }

  let disposed = false;
  return Object.assign(registered, {
    card(key: string, columns: number, opts: { full?: boolean } = {}): string[] {
      return cards.get(key)?.(columns, opts) ?? [];
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const off of offs.splice(0)) off();
      for (const config of registered) bus.emit("input-mode:unregister", { id: config.id });
    },
  });
}

/** The agent modes as settings describe them, registered again on reload(). */
export interface MountedAgentModes {
  /** Read the settings again and register the modes they describe now. */
  reload(): void;
  /** The modes registered now. */
  modes(): readonly ResolvedAgentMode[];
  /** Your backend (see AgentModeMemory.home). */
  homeBackend(): string | null;
  /** The card of the mode `key` opens, as registered now (see
   *  AgentModeRegistration.card). */
  card(key: string, columns: number, opts?: { full?: boolean }): string[];
}

/**
 * Register the agent modes `read()` describes, so that `/settings keys` can change
 * a key and have it take effect at once: reload() takes the modes back and
 * registers them again. What the modes learnt (the backends' models and
 * folders, your backend) carries over; the ← picks of the session start
 * afresh.
 */
export function mountAgentModes(
  bus: EventBus,
  read: () => Pick<Settings, "agentModes" | "agentPresets">,
  deps: Omit<AgentModeDeps, "presets" | "memory" | "compare"> = {},
  /** The settings already resolved (the CLI's banner did), so their
   *  warnings are not printed twice. */
  first?: { modes: ResolvedAgentMode[]; presets: AgentPreset[]; compare?: CompareSetting },
): MountedAgentModes {
  const memory: AgentModeMemory = {
    identity: deps.initialIdentity ?? null, identities: new Map(), home: null, folders: new Map(), fresh: new Set(),
  };
  let resolved: ResolvedAgentMode[] = [];
  let current: AgentModeRegistration | null = null;
  const mount = (given?: { modes: ResolvedAgentMode[]; presets: AgentPreset[]; compare?: CompareSetting }) => {
    const settings = given ? undefined : read();
    resolved = given?.modes ?? resolveAgentModes(settings);
    const presets = given?.presets ?? resolveAgentPresets(settings);
    const compare = given?.compare !== undefined ? given.compare : resolveCompareSetting(settings ?? {});
    current = registerAgentModes(bus, resolved, { ...deps, presets, memory, compare });
  };
  mount(first);
  return {
    reload() {
      current?.dispose();
      mount();
    },
    modes: () => resolved,
    homeBackend: () => (memory.home ??=
      (deps.call?.("backend:active") as ActiveBackend | null | undefined)?.name ?? null),
    card: (key, columns, opts) => current?.card(key, columns, opts) ?? [],
  };
}
