/**
 * User settings loaded from ~/.agent-sh/settings.json.
 *
 * Settings are loaded once at startup and available synchronously
 * throughout the app. Unknown keys are preserved on write.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { normalizeReasoningLevels } from "./reasoning-levels.js";
export { effectiveReasoningLevel, REASONING_LEVELS } from "./reasoning-levels.js";

/** Root config directory. Override via AGENT_SH_HOME for isolated instances
 *  (testing, multi-agent setups). Path is resolved at module load. */
export const CONFIG_DIR = process.env.AGENT_SH_HOME
  ? path.resolve(process.env.AGENT_SH_HOME)
  : path.join(os.homedir(), ".agent-sh");
const SETTINGS_PATH = path.join(CONFIG_DIR, "settings.json");

/** Per-model capability overrides. */
export interface ModelCapabilityConfig {
  /** Model identifier. */
  id: string;
  /** Whether the model supports reasoning/thinking tokens. */
  reasoning?: boolean;
  /** Context window size in tokens for this specific model. */
  contextWindow?: number;
  /** Max output tokens for this model. */
  maxTokens?: number;
  /** Echo reasoning_content back on assistant turns. Required by DeepSeek. */
  echoReasoning?: boolean;
  /** Content modalities the model supports (e.g. ["text", "image"]). */
  modalities?: ("text" | "image")[];
  /** Thinking levels this model accepts, from off/minimal/low/medium/high/xhigh/max.
   *  Other preferences map to the nearest one. Omit for the default ladder. */
  reasoningLevels?: string[];
}

/**
 * What a jail reaches besides the project: the `jail` settings section (for
 * every jailed key and run), or a key's own `jail: { … }` on top of it.
 */
export interface JailSettings {
  /** The internet (default true): through pasta, which keeps everything on
   *  this machine out of reach; without pasta the jail shares this machine's
   *  network. false: loopback only (nix still downloads through its daemon). */
  web?: boolean;
  /** /dev/kvm in the jail, for VMs (default: when it exists). */
  kvm?: boolean;
  /** The nix daemon (default true): `nix run`, `nix shell`, `nix build`. */
  nix?: boolean;
  /** More writable folders (`~` expands), e.g. a shared build cache;
   *  read-only in a read-only (r) jail. */
  rw?: string[];
  /** More readable folders, e.g. a sibling project. */
  ro?: string[];
  /**
   * With web off, a backend that runs whole in the jail (claude-code, pi,
   * an ACP agent) still reaches its own API through agent-sh's proxy: these
   * hosts are added to the ones it knows (`host` is port 443, `host:port`
   * another, `*.example.com` any below). ash needs none: it asks its API
   * from outside the jail.
   */
  egress?: string[];
}

/** A jail's web when nothing says otherwise. */
export const JAIL_WEB_DEFAULT = true;

/**
 * A key's jail options on top of the `jail` section: web, kvm and nix are
 * replaced, rw, ro and egress added to.
 */
export function mergeJailSettings(base: JailSettings | undefined, own: JailSettings | undefined): JailSettings {
  const out: JailSettings = { ...base, ...own };
  for (const list of ["rw", "ro", "egress"] as const) {
    const all = [...new Set([...(base?.[list] ?? []), ...(own?.[list] ?? [])])];
    if (all.length > 0) out[list] = all;
    else delete out[list];
  }
  return out;
}

/** One agent activation trigger (the character typed at an empty prompt). */
export interface AgentModeConfig {
  /** Human-readable name; defaults to "agent" for `>` and `agent <trigger>` otherwise. */
  label?: string;
  /** Prompt icon shown while typing; defaults to the trigger itself (`❯` for `>`). */
  promptIcon?: string;
  /** Status indicator shown before the icon; defaults to `●`. */
  indicator?: string;
  /** Backend to answer this mode's queries (e.g. "ash", "claude-code", "pi"). */
  backend?: string;
  /** Provider to select before submitting this mode's query. */
  provider?: string;
  /** Model to select before submitting this mode's query. */
  model?: string;
  /** Label of an `agentPresets` entry this mode always uses. Pinning a
   *  preset (or setting backend/model here) turns the ↑/↓ selector off. */
  preset?: string;
  /** The Claude Code agent this key runs as (a name from `~/.claude/agents/`
   *  or the project's `.claude/agents/`). Only for backends with the `agent`
   *  capability, and only with access rw or j. */
  agent?: string;
  /**
   * Read-only mode: file-writing tools are unavailable, shell commands run in
   * an OS read-only filesystem sandbox where possible, and the agent stages
   * proposed commands at the shell prompt instead of running them.
   */
  readOnly?: boolean;
  /**
   * Terminal-only mode: no tools that read files or run commands. The agent
   * answers from your recent terminal history (commands and their output)
   * and the conversation; it can still stage a command at your prompt.
   */
  terminalOnly?: boolean;
  /**
   * Jailed mode: the agent works in a jail around the project at your cwd
   * (its git work tree, else the directory), the only place it can change
   * files. Everything it runs is inside: the system read-only, an empty
   * home, git config/hooks and agent settings read-only, `nix run`
   * available. `true` uses the `jail` section; an object adds to it (see
   * JailSettings). `readOnly` and `terminalOnly` win over it.
   */
  jail?: boolean | JailSettings;
  /** Extra system-prompt text for this mode's queries. */
  systemPrompt?: string;
  /** File holding system-prompt text (`~` expands), read again on every
   *  query so edits apply without a restart. Used when `systemPrompt` is unset. */
  systemPromptFile?: string;
  /** "append" (default) adds the text to the backend's own system prompt;
   *  "replace" sends only this text as the system prompt. */
  systemPromptMode?: "append" | "replace";
  /**
   * Terminal history (default true): your recent commands and their output
   * reach the agent, which acts as a terminal helper. `false` makes the mode
   * a folder agent: a coding agent in the current directory that sees no
   * shell history. Toggled for the session with ← in the prompt (`h`).
   */
  history?: boolean;
  /** Thinking level for this key's queries (one of the backend's levels,
   *  e.g. off, low, medium, high); unset: the backend's own level. Changed
   *  with ← in the prompt. */
  thinking?: string;
  /** The colour of this key's prompt sign, its question box, spinner, tool
   *  lines and menus: a name (red, green, yellow, blue, magenta, cyan,
   *  white, gray, bright-red, bright-green, bright-yellow, bright-blue,
   *  bright-magenta, bright-cyan, orange, pink, purple) or `#rrggbb` /
   *  `#rgb`. Unset: the key's own colour (`#` magenta, `?` yellow, …,
   *  `>` the theme's accent). */
  color?: string;
  /** @deprecated No longer used and ignored: a terminal-only key answers and hands you back to the shell, the others stay open. */
  followUp?: "direct" | "interactive";
}

/** One entry of the ↑/↓ selector in agent modes: who answers the query. */
export interface AgentPreset {
  /** Name shown in the prompt, e.g. "claude opus". Must be unique. */
  label: string;
  /** Backend to switch to (e.g. "ash", "claude-code", "pi"). Omit to keep the active one. */
  backend?: string;
  /** Provider of `model` (ash/pi). Optional when the model id is unambiguous. */
  provider?: string;
  /** Model id, e.g. "opus" (claude-code), "qwen3.8-flash-next" (ash). */
  model?: string;
}

/**
 * A mode entry may be `false` to disable an inherited default (notably `>`),
 * or another trigger character to make this one an alias of that mode
 * (`"#": ">"` opens the `>` mode with `#`).
 */
export type AgentModeSetting = AgentModeConfig | boolean | string;

/** Provider profile — a named LLM configuration. */
export interface ProviderConfig {
  /** API key: a literal, `$ENV_VAR`/`${ENV_VAR}` references, or `!command`
   *  whose output is the key (e.g. `!pass show mistral`). */
  apiKey?: string;
  /** Base URL for OpenAI-compatible API. */
  baseURL?: string;
  /** Default model to use. Falls back to first entry in models list. */
  defaultModel?: string;
  /** Models available for cycling. Plain strings or objects with capabilities. */
  models?: (string | ModelCapabilityConfig)[];
  /** Ask the API which models it has (GET `<baseURL>/models`) and what each
   *  can do. Only the ones `models` names are offered; the rest wait,
   *  disabled, until `models` (or `/models`) names them. */
  fetchModels?: boolean;
  /** Context window size in tokens (e.g. 128000). Used for usage display. */
  contextWindow?: number;
  /** Case-insensitive regex sources matched against model id; matches default
   *  to echoReasoning=true. Per-model echoReasoning still wins. */
  echoReasoningPatterns?: string[];
  /** Borrow another registered provider's reasoning request shape by id
   *  (e.g. "openrouter"). Defaults to OpenAI-compat. */
  reasoningShape?: string;
  /** Thinking levels for every model of this provider (a model's own list wins). */
  reasoningLevels?: string[];
  /** Extra fields merged into every request body sent to this provider, e.g. for
   *  OpenRouter `{ "provider": { "zdr": true, "data_collection": "deny" } }` to route
   *  only to endpoints that neither retain nor train on prompts.  Cannot override
   *  messages, tools, model or max_tokens. */
  requestBody?: Record<string, unknown>;
}

export interface Settings {
  /** Extensions to load (npm packages or file paths). */
  extensions?: string[];
  /** Max agent query history entries to keep. */
  historySize?: number;

  // ── Provider profiles ─────────────────────────────────────
  /** Named provider configurations. */
  providers?: Record<string, ProviderConfig>;
  /** Which provider to use by default. */
  defaultProvider?: string;
  /** Preferred agent backend (extension name, e.g. "pi", "claude-code"). */
  defaultBackend?: string;
  /** Default thinking/reasoning effort level for new sessions ("off"|"low"|"medium"|"high"). */
  thinkingLevel?: string;

  // ── Shell output spill ────────────────────────────────────
  /** Shell output lines before spill-to-tempfile kicks in. */
  shellTruncateThreshold?: number;
  /** Lines kept from start of spilled shell output. */
  shellHeadLines?: number;
  /** Lines kept from end of spilled shell output. */
  shellTailLines?: number;
  /** Lines of command output a terminal-only query (the `?` key, no tools) sees
   *  in its <shell_events>, newest command first; an output over what is left is
   *  cut in the middle. */
  shellTerminalOnlyLines?: number;
  /** User commands (with output) a fresh agent conversation starts with: the
   *  first query, the first one after switching backend, or after a reset.
   *  Later queries get only commands run since the previous one. 0 = none. */
  shellHistoryWindow?: number;

  // ── History ──────────────────────────────────────────────
  /** Max history file size in bytes (default: 102400 = 100KB). */
  historyMaxBytes?: number;
  /** Number of prior history entries to load on startup (default: 50). */
  historyStartupEntries?: number;
  /**
   * Override the history file path. Defaults to `~/.agent-sh/history`.
   * The `AGENT_SH_HISTORY_FILE` env var takes precedence over this setting.
   * Use a per-project path to keep sessions isolated (e.g. embedding apps
   * that boot agent-sh as a library against a specific working tree).
   */
  historyFilePath?: string;
  autoCompact?: boolean;
  autoCompactThreshold?: number;

  // ── Display ───────────────────────────────────────────────
  /** Width of agent responses: `"full"` uses the whole terminal, a number
   *  (20 or more) caps prose and code blocks at that many columns. */
  contentWidth?: number | "full";
  /** The colour theme: `"default"` or `"vibe"`. `/theme` switches it and
   *  saves the choice here. */
  theme?: string;
  /** How much of a turn is drawn: `"normal"` (default) everything — thinking,
   *  tool calls and their output, the usage line; `"clean"` the query box, the
   *  answer and errors only (nothing about the tools, no usage line);
   *  `"think"` like clean, with the thinking text streamed between the
   *  question and the answer; `"full"` like normal, with thinking text shown; `"focus"` hides the turn's
   *  work while it runs (thinking, tools and their output, the text between
   *  steps, the usage line): only your question's box, its frame animated, and
   *  the prompt stay on screen; the final answer appears in one piece when the
   *  turn ends. `/output` sets it and saves the choice here; Ctrl-O cycles it;
   *  `/focus` toggles it. */
  outputMode?: "clean" | "think" | "normal" | "full" | "focus";
  /** How the frame of the question's box moves in focus while the agent
   *  works: `"light"` (default) a light runs around the frame, `"pulse"` the
   *  whole frame slowly brightens and dims, `"off"` a still frame.
   *  `/focus light|pulse|off` sets it. */
  focusAnimation?: "light" | "pulse" | "off";
  /** Display names for models in the agent prompt, the model picker and the
   *  query box, keyed by `provider/id` or the bare id
   *  (`{ "strata/swift-1.5": "swift", "opus": "Opus" }`). */
  modelLabels?: Record<string, string>;
  /** Max command output lines shown inline in TUI. */
  maxCommandOutputLines?: number;
  /** Max read tool output lines shown inline in TUI (0 = hide). */
  readOutputMaxLines?: number;
  /** Max diff lines rendered in the TUI (Infinity = no limit). */
  diffMaxLines?: number;
  /** Lines of head content shown when a brand-new file is created. */
  newFilePreviewLines?: number;

  // ── Agent integration ─────────────────────────────────────
  /** Tool protocol:
   *   "api" — all tools sent with full schema.
   *   "deferred" — extensions dispatched through `use_extension(name, args)` meta-tool.
   *   "deferred-lookup" — extensions loaded on demand via `load_tool(names[])`; once loaded, callable as first-class tools.
   *   "inline" — tools described as text.
   */
  toolMode?: "api" | "deferred" | "deferred-lookup" | "inline";
  /**
   * Extra tool names treated as "core" in deferred / deferred-lookup mode —
   * always sent with full schema instead of requiring an explicit load_tool
   * call. Useful when an extension registers a substrate tool that should
   * have first-class footing alongside the kernel built-ins.
   */
  coreTools?: string[];
  /** Additional directories to scan for skills (supports ~ expansion). */
  skillPaths?: string[];
  /**
   * Enable the "diagnose" tool — lets the agent evaluate JavaScript
   * expressions against its own runtime state. Powerful for introspection
   * (e.g. this.conversation.turns.length) but grants arbitrary code
   * execution within the agent process. Off by default because the
   * agent already has unrestricted bash access — this is a convenience,
   * not a new capability.
   */
  diagnose?: boolean;

  // ── Identity & startup ───────────────────────────────────
  /** Show a startup banner when agent-sh launches. */
  startupBanner?: boolean;
  /** Show a subtle agent-sh indicator in the shell prompt. */
  promptIndicator?: boolean;
  /**
   * Agent activation triggers, keyed by the character typed at an empty
   * prompt. Omitted -> `{ ">": {} }`. If a map is given, `>` stays available
   * unless it is set to `false`. A string value aliases another trigger
   * (`"#": ">"` opens the `>` mode with `#`). Only the keys in
   * SAFE_TRIGGERS (src/shell/agent-modes.ts) are accepted.
   */
  agentModes?: Record<string, AgentModeSetting>;
  /**
   * Backend/model combinations to choose from with ↑/↓ in an agent mode
   * (history moves to Ctrl-P/Ctrl-N). The choice applies on submit, lasts for
   * the session, and is not saved.
   */
  agentPresets?: AgentPreset[];
  /**
   * Every jail's options (keys set to `j`, and ← → j in the prompt): web,
   * kvm, nix, and more writable/readable folders. A key's `jail: { … }`
   * adds to these.
   */
  jail?: JailSettings;

  // ── Built-in extensions ──────────────────────────────────
  /** Names of loader-managed built-in extensions to disable
   * (slash-commands, theme, output-mode, file-autocomplete, codex-provider). */
  disabledBuiltins?: string[];

  /**
   * Names of user extensions in ~/.agent-sh/extensions/ to skip when
   * auto-discovering. Match by basename without extension for files
   * (e.g. "peer-mesh" matches peer-mesh.ts), or by directory name for
   * directory-style extensions (e.g. "superash" matches superash/index.ts).
   * Beats having to rename files to .disabled every time.
   */
  disabledExtensions?: string[];
}

const DEFAULTS: Required<Settings> = {
  extensions: [],
  historySize: 500,
  providers: {},
  defaultProvider: undefined as unknown as string,
  defaultBackend: "ash",
  thinkingLevel: undefined as unknown as string,
  toolMode: "api" as "api" | "deferred" | "deferred-lookup" | "inline",
  coreTools: [],
  shellTruncateThreshold: 20,
  shellHeadLines: 10,
  shellTailLines: 10,
  shellTerminalOnlyLines: 1000,
  shellHistoryWindow: 10,
  historyMaxBytes: 104857600, // 100MB — history is only accessed via search/expand, never loaded wholesale
  historyStartupEntries: 100,
  historyFilePath: undefined as unknown as string,
  autoCompact: true,
  autoCompactThreshold: 0.5,
  contentWidth: "full" as number | "full",
  theme: "default",
  outputMode: "normal" as "clean" | "think" | "normal" | "full" | "focus",
  focusAnimation: "light" as "light" | "pulse" | "off",
  modelLabels: {},
  maxCommandOutputLines: 3,
  readOutputMaxLines: 10,
  diffMaxLines: Infinity,
  newFilePreviewLines: 5,
  skillPaths: [],
  diagnose: false,
  startupBanner: true,
  promptIndicator: true,
  agentModes: { ">": {} } as Record<string, AgentModeSetting>,
  agentPresets: [],
  jail: {},
  disabledBuiltins: [],
  disabledExtensions: [],
};

let cached: Settings | null = null;
let envOverrides: Partial<Settings> | null = null;
let sessionOverlay: Partial<Settings> = {};

export type SettingSource = "session" | "env" | "file" | "default";

/** Settings owned by a host. The global adapter retains the CLI's disk/env behavior. */
export interface SettingsService {
  get(): Required<Settings>;
  setSessionOverlay(patch: Partial<Settings>): void;
  clearSessionOverlay(...keys: (keyof Settings)[]): void;
  getSettingSource(key: keyof Settings): SettingSource;
  /** Returns false when the change could not be persisted. */
  update(patch: Record<string, unknown>): boolean | void;
  getExtensionSettings<T extends Record<string, unknown>>(namespace: string, defaults: T): T;
  getProviderNames(): string[];
  resolveProvider(name: string): ResolvedProvider | null;
}

/**
 * Create an isolated, in-memory service from a snapshot (not from global
 * settings, disk, or environment overrides). Snapshot keys use the "file"
 * source label; updates deep-merge into that baseline without writing to disk.
 * Session overlays are shallow, just like the legacy settings API. Inputs and
 * returned values are cloned so nested arrays/provider/extension settings
 * cannot leak between services or mutate their baselines.
 */
export function createSettingsService(snapshot: Settings | Record<string, unknown> = {}): SettingsService {
  const defaults = structuredClone(DEFAULTS);
  let baseline = structuredClone(snapshot) as Record<string, unknown>;
  let overlay: Partial<Settings> = {};
  const get = (): Required<Settings> => structuredClone({ ...defaults, ...baseline, ...overlay });
  return {
    get,
    setSessionOverlay(patch) {
      overlay = { ...overlay, ...structuredClone(patch) };
    },
    clearSessionOverlay(...keys) {
      if (keys.length === 0) overlay = {};
      else for (const key of keys) delete overlay[key];
    },
    getSettingSource(key) {
      if (key in overlay) return "session";
      return key in baseline ? "file" : "default";
    },
    update(patch) {
      baseline = deepMerge(baseline, structuredClone(patch));
      return true;
    },
    getExtensionSettings(namespace, defaults) {
      const ext = (get() as unknown as Record<string, unknown>)[namespace];
      return structuredClone(ext && typeof ext === "object" && !Array.isArray(ext)
        ? { ...defaults, ...ext }
        : defaults);
    },
    getProviderNames: () => Object.keys(get().providers ?? {}),
    resolveProvider: (name) => resolveProviderFromSettings(name, get()),
  };
}

/** Default service: deliberately delegates to the legacy process-global API. */
export const globalSettingsService: SettingsService = {
  get: getSettings,
  setSessionOverlay,
  clearSessionOverlay,
  getSettingSource,
  update: updateSettings,
  getExtensionSettings,
  getProviderNames,
  resolveProvider,
};

function parseBoolEnv(raw: string | undefined, key: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "on" || v === "true" || v === "1") return true;
  if (v === "off" || v === "false" || v === "0") return false;
  console.error(`[agent-sh] Warning: ${key}="${raw}" is not a boolean (off|on|true|false|0|1); ignoring.`);
  return undefined;
}

function parseUnitFloatEnv(raw: string | undefined, key: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    console.error(`[agent-sh] Warning: ${key}="${raw}" is not a number in [0, 1]; ignoring.`);
    return undefined;
  }
  return n;
}

function loadEnvOverrides(): Partial<Settings> {
  if (envOverrides) return envOverrides;
  const out: Partial<Settings> = {};
  const ac = parseBoolEnv(process.env.AGENT_SH_AUTO_COMPACT, "AGENT_SH_AUTO_COMPACT");
  if (ac !== undefined) out.autoCompact = ac;
  const th = parseUnitFloatEnv(process.env.AGENT_SH_AUTO_COMPACT_THRESHOLD, "AGENT_SH_AUTO_COMPACT_THRESHOLD");
  if (th !== undefined) out.autoCompactThreshold = th;
  envOverrides = out;
  return envOverrides;
}

/** Load settings from disk (cached after first call). */
export function getSettings(): Settings & typeof DEFAULTS {
  if (!cached) {
    try {
      const raw = fs.readFileSync(SETTINGS_PATH, "utf-8");
      cached = JSON.parse(raw) as Settings;
    } catch (err) {
      if (err instanceof SyntaxError) {
        // err.message quotes file contents; keep secrets out of logs.
        console.error(`[agent-sh] Warning: invalid JSON in ${SETTINGS_PATH}`);
      }
      cached = {};
    }
  }
  return { ...DEFAULTS, ...cached, ...loadEnvOverrides(), ...sessionOverlay };
}

export function setSessionOverlay(patch: Partial<Settings>): void {
  sessionOverlay = { ...sessionOverlay, ...patch };
}

export function clearSessionOverlay(...keys: (keyof Settings)[]): void {
  if (keys.length === 0) {
    sessionOverlay = {};
    return;
  }
  const next = { ...sessionOverlay };
  for (const k of keys) delete next[k];
  sessionOverlay = next;
}

export function getSettingSource(key: keyof Settings): SettingSource {
  if (key in sessionOverlay) return "session";
  if (key in loadEnvOverrides()) return "env";
  if (cached && key in cached) return "file";
  return "default";
}

/**
 * Get settings for an extension, namespaced under its key in settings.json.
 *
 * Example settings.json:
 *   { "latex-images": { "dpi": 600, "fgColor": "ffffff" } }
 *
 * Usage in extension:
 *   const config = getExtensionSettings("latex-images", { dpi: 300, fgColor: "d4d4d4" });
 *   // config.dpi === 600 (overridden), config.fgColor === "ffffff" (overridden)
 */
export function getExtensionSettings<T extends Record<string, unknown>>(
  namespace: string,
  defaults: T,
): T {
  const all = getSettings() as unknown as Record<string, unknown>;
  const ext = all[namespace];
  if (ext && typeof ext === "object" && !Array.isArray(ext)) {
    return { ...defaults, ...(ext as Partial<T>) };
  }
  return defaults;
}

/** Reset cached settings (for testing or after external edit). */
export function reloadSettings(): void {
  cached = null;
  envOverrides = null;
  sessionOverlay = {};
}

/**
 * Deep-merge a patch into ~/.agent-sh/settings.json on disk.
 *
 * Reads the raw file (preserving unknown keys), merges the patch, writes back
 * with 2-space indentation, and clears the cache so subsequent getSettings()
 * calls see the new values.
 *
 * Used by runtime controls (`/model`, `/backend`) that want their selection
 * to persist as the default across restarts.
 */
export function updateSettings(patch: Record<string, unknown>): boolean {
  let existing: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(SETTINGS_PATH, "utf-8");
    existing = JSON.parse(raw) as Record<string, unknown>;
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) throw new SyntaxError();
  } catch (err) {
    // Missing file starts fresh; never overwrite a file we couldn't parse.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[agent-sh] Warning: could not read ${SETTINGS_PATH} as a settings object; left unchanged`);
      return false;
    }
  }

  const merged = deepMerge(existing, patch);

  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2) + "\n", "utf-8");
    cached = null;
    return true;
  } catch (err) {
    console.error(`[agent-sh] Warning: failed to update ${SETTINGS_PATH}: ${(err as Error).message}`);
    return false;
  }
}

/** Merge `source` into `target`; a key set to `undefined` in `source` is
 *  removed (`/settings keys` unsets a key's backend or deletes a key this way). */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) {
      delete out[key];
      continue;
    }
    const existing = out[key];
    if (
      val !== null && typeof val === "object" && !Array.isArray(val) &&
      existing !== null && typeof existing === "object" && !Array.isArray(existing)
    ) {
      out[key] = deepMerge(existing as Record<string, unknown>, val as Record<string, unknown>);
    } else if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      // A new object: merged into nothing, so its undefined keys go too.
      out[key] = deepMerge({}, val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Expand $ENV_VAR references in a string.
 * Supports $VAR and ${VAR} syntax.
 */
export function expandEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, plain) => {
    const name = braced || plain;
    return process.env[name] ?? "";
  });
}

const commandSecrets = new Map<string, string>();

/**
 * A secret from settings.json. `!command` runs the command with /bin/sh and
 * uses its trimmed output (once per process), like pi's models.json, so a
 * key can stay in a password manager or another tool's credential file;
 * anything else goes through expandEnvVars. A failing command yields "".
 */
export function resolveSecret(value: string): string {
  if (!value.startsWith("!")) return expandEnvVars(value);
  const command = value.slice(1).trim();
  let secret = commandSecrets.get(command);
  if (secret === undefined) {
    try {
      secret = execFileSync("/bin/sh", ["-c", command], {
        encoding: "utf-8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (err) {
      // Name the command, never its output: it may hold the secret.
      const code = (err as { status?: number | null }).status;
      console.error(`[agent-sh] apiKey command failed${code != null ? ` (exit ${code})` : ""}: ${command}`);
      secret = "";
    }
    commandSecrets.set(command, secret);
  }
  return secret;
}

/** Resolved provider ready for use (env vars expanded, defaults applied). */
export interface ResolvedProvider {
  id: string;
  apiKey?: string;
  baseURL?: string;
  defaultModel?: string;
  models: string[];
  /** User explicitly listed `models` (locks the catalog to that list). */
  modelsExplicit: boolean;
  /** The API lists the models (settings `fetchModels`); `models` is the enabled ones. */
  fetchModels?: boolean;
  contextWindow?: number;
  /** Provider supports the reasoning_effort parameter. Default: true. */
  supportsReasoningEffort?: boolean;
  /** Per-model capabilities, keyed by model id. */
  modelCapabilities?: Map<string, { reasoning?: boolean; contextWindow?: number; maxTokens?: number; echoReasoning?: boolean; modalities?: ("text" | "image")[]; reasoningLevels?: string[] }>;
  /** Borrow another registered provider's reasoning request shape by id. */
  reasoningShape?: string;
  reasoningLevels?: string[];
}

/**
 * Resolve a provider config by name from settings.
 * Returns null if provider not found.
 */
export function resolveProvider(name: string): ResolvedProvider | null {
  return resolveProviderFromSettings(name, getSettings());
}

function resolveProviderFromSettings(name: string, settings: Settings): ResolvedProvider | null {
  const provider = settings.providers?.[name];
  if (!provider) return null;

  const rawModels = provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []);
  const modelIds: string[] = [];
  const caps = new Map<string, { reasoning?: boolean; contextWindow?: number; maxTokens?: number; echoReasoning?: boolean; modalities?: ("text" | "image")[]; reasoningLevels?: string[] }>();
  for (const m of rawModels) {
    if (typeof m === "string") {
      modelIds.push(m);
    } else {
      modelIds.push(m.id);
      const reasoningLevels = normalizeReasoningLevels(m.reasoningLevels);
      if (m.reasoning !== undefined || m.contextWindow !== undefined || m.maxTokens !== undefined || m.echoReasoning !== undefined || m.modalities !== undefined || reasoningLevels) {
        caps.set(m.id, { reasoning: m.reasoning, contextWindow: m.contextWindow, maxTokens: m.maxTokens, echoReasoning: m.echoReasoning, modalities: m.modalities, reasoningLevels });
      }
    }
  }

  const defaultModel = provider.defaultModel ?? modelIds[0];

  return {
    id: name,
    apiKey: provider.apiKey ? resolveSecret(provider.apiKey) : undefined,
    baseURL: provider.baseURL,
    defaultModel,
    models: modelIds.length ? modelIds : (defaultModel ? [defaultModel] : []),
    modelsExplicit: Array.isArray(provider.models),
    ...(provider.fetchModels === true && { fetchModels: true }),
    contextWindow: provider.contextWindow,
    modelCapabilities: caps.size > 0 ? caps : undefined,
    reasoningShape: provider.reasoningShape,
    reasoningLevels: normalizeReasoningLevels(provider.reasoningLevels),
  };
}

/** Get all configured provider names. */
export function getProviderNames(): string[] {
  const settings = getSettings();
  return Object.keys(settings.providers ?? {});
}
