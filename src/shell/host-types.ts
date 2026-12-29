import type { EventBus, BusEvents } from "../core/event-bus.js";
import type { CoreConfig, CoreContext } from "../core/types.js";
import type { AgentSurface } from "../agent/host-types.js";
import type { ConversationInfo } from "../agent/conversation-store.js";
import type { QuestInfo } from "../agent/quests.js";
import type { ColorPalette } from "../utils/palette.js";
import type { Compositor, RenderSurface } from "../utils/compositor.js";
import type { BlockTransformOptions, FencedBlockTransformOptions } from "../utils/stream-transform.js";

export type { BlockTransformOptions, FencedBlockTransformOptions } from "../utils/stream-transform.js";
export type { RenderSurface } from "../utils/compositor.js";

/** A bus event whose payload is empty (Record<string, never>). */
type EmptyPayloadEvent = {
  [K in keyof BusEvents]: BusEvents[K] extends Record<string, never> ? K : never;
}[keyof BusEvents];

// ── Remote sessions ──────────────────────────────────────────────

export interface RemoteSessionOptions {
  /** The surface to render agent output to. */
  surface: RenderSurface;
  /** Suppress response borders (default: true). */
  suppressBorders?: boolean;
  /** Suppress user query box (default: false).
   *  True for sessions with their own input (rsplit, overlay).
   *  False for sessions where input comes from the main shell (split). */
  suppressQueryBox?: boolean;
  /** Suppress usage stats line (default: true). */
  suppressUsage?: boolean;
}

export interface RemoteSession {
  /** Submit a query to the agent from this session. */
  submit(query: string): void;
  /** The surface this session renders to. */
  readonly surface: RenderSurface;
  /** Whether this session is currently active. */
  readonly active: boolean;
  /** Tear down — restores all routing and advisors. */
  close(): void;
}

// ── Input modes ──────────────────────────────────────────────────

/**
 * Configuration for a registered input mode.
 * Extensions emit "input-mode:register" with this shape to add new modes.
 */
export interface InputModeConfig {
  id: string;              // unique identifier, e.g. "agent", "translate"
  trigger: string;         // single char trigger at empty line start: "?", ">"
  /** More single-char triggers that open this same mode, e.g. ["#", "."]
   *  as easier-to-type alternatives to ">". */
  aliases?: string[];
  label: string;         // human-readable label shown in prompt
  promptIcon: string;      // the chevron/icon character, e.g. "❯", "⟩"
  indicator: string;       // status indicator shown before the icon, e.g. "❓", "●"
  /** The mode's own colour as an SGR (its settings' `color`, parsed), which
   *  its sign, question box, spinner, tool lines and menus wear; unset: the
   *  colour of the key it was opened with (see mode-style.ts). */
  color?: string;
  onSubmit(query: string, bus: EventBus): void;
  returnToSelf: boolean;   // re-enter this mode after agent processing?
  /** True when the mode closes after a query's answer instead of opening
   *  again (a terminal-only mode: it answers, stages a command, and you are
   *  back at the shell). */
  leaveAfterAnswer?(): boolean;
  /** `!command` in this mode runs the command at the shell prompt instead
   *  of submitting it (as in coding agents); input-mode:shell-command says so.
   *  `!!command` does too, and asks the mode about it when it is over. */
  shellEscape?: boolean;
  /** ↑ (-1) / ↓ (+1) with no autocomplete open. Return true when the mode
   *  used the key (e.g. to cycle a selector); otherwise it browses history.
   *  Ctrl-P/Ctrl-N always browse history. */
  onArrow?(delta: -1 | 1): boolean;
  /** Text shown before the indicator in place of the backend/model info;
   *  undefined keeps the default. */
  promptInfo?(): string | undefined;
  /** ← with the cursor at the start of the input highlights the prompt info
   *  and asks for a picker; ↑/↓ then step it (promptInfo shows the pick),
   *  Enter, → or typing keep the pick, Esc restores the one from before ←.
   *  Undefined when there is nothing to pick. `key` is the key the mode was
   *  opened with: its trigger, or an alias of it. */
  picker?(key?: string): ModePicker | undefined;
  /** The earlier prompts of the conversation this mode's queries go to,
   *  oldest first. Esc on an empty prompt lists them to go back to. */
  rewindPoints?(): Array<{ id: string; text: string }>;
  /** Take the conversation back to just before prompt `id` (it and all
   *  after it are forgotten). False when that could not be done. */
  rewind?(id: string): boolean;
  /** `/new`: the next query starts a new conversation on the backend this
   *  mode asks. */
  newConversation?(): void;
  /** The quest tree of the conversation this mode's queries go to, oldest
   *  first (main, then its sidequests). Esc on an empty prompt shows it
   *  instead of the flat list. Undefined when the backend does not answer
   *  agent:get-quests (a backend without quests): the flat list stays. */
  quests?(): QuestInfo[] | undefined;
  /** Start a sidequest of the quest holding prompt `fromPromptId`, after
   *  that prompt's answer; it becomes the active quest. False when that
   *  could not be done. */
  questStart?(fromPromptId: string): boolean;
  /** Make quest `id` the active quest. With `summary` — only for an
   *  ancestor of the active quest — the side is summed up for it first.
   *  False when that could not be done. */
  questSwitch?(id: string, summary?: boolean): boolean;
  /** The saved conversations of the shell's folder this mode's key started,
   *  newest first (agent:get-conversations with that key). Esc on an empty
   *  prompt with nothing asked yet lists them to resume one, and the Esc
   *  tree's last row opens the same list. Undefined when the backend does
   *  not answer agent:get-conversations or is not the active one; an
   *  answered empty list means none are saved. */
  conversations?(): ConversationInfo[] | undefined;
  /** Resume a saved conversation by `id` (from conversations()). False when
   *  that could not be done. */
  resumeConversation?(id: string): boolean;
  /** A key that, typed first into the empty prompt, opens the mode `mode`
   *  (by id) instead of becoming text — the `>` key in the `>` prompt opens
   *  `>>`. Only the character itself does this, not an alias that opened the
   *  prompt, and never pasted text. */
  firstKeyOpens?: { key: string; mode: string };
  /** Backspace on the empty prompt returns to the mode `mode` (by id) and
   *  emits `event` on the bus, instead of leaving to the shell — the `>>`
   *  prompt goes back to `>` and ends the comparison. */
  emptyBackspace?: { mode: string; event?: EmptyPayloadEvent };
  /** Esc on the empty prompt leaves at once: no list of earlier prompts, no
   *  quest tree, no saved conversations (the `>>` prompt). */
  plainEscape?: boolean;
  /** Text typed while a turn runs is not steered into it; Enter queues it as
   *  the next question (the `>>` prompt: only the first of two agents would
   *  get a steer). */
  queueNotSteer?: boolean;
}

export interface ModePicker {
  /** Step the focused choice; false when it did not change. */
  cycle(delta: -1 | 1): boolean;
  /** Restore every choice from before the picker opened. */
  cancel(): void;
  /** The picker closed keeping its changes (not Esc): save them. */
  commit?(): void;
  /** Choices besides the model, drawn left of it while the picker is open
   *  (`h:on  rw  [ash (strata/swift-1.5)]`). Without segments the picker
   *  has the model (or preset) only. */
  segments?(): PickerSegment[];
  /** Move the focus one segment left (-1) or right (+1); false at the edge
   *  (→ on the rightmost segment then closes the picker, ← on the leftmost
   *  opens `settings`). */
  focus?(delta: -1 | 1): boolean;
  /** The command whose menu sets the mode up (`/settings keys ?`): ← past the
   *  leftmost choice keeps the picks and opens that menu in the input. */
  settings?(): string;
  /** Lines printed above the prompt for Enter: the mode at a glance,
   *  at most `columns` wide. */
  card?(columns: number): string[];
  /** Typing while the model is focused: ↑/↓ step only through the models
   *  whose name or provider contains `query` (any case), and the first of
   *  them is picked unless the pick already matches; "" lists all again.
   *  False (or undefined) when the focus cannot be searched: the key then
   *  leaves the picker and is typed as before. */
  search?(query: string): boolean;
  /** The choices `search` left, in order, for the list under the prompt. */
  choices?(): PickerChoice[];
}

/** One model in the picker's search list. */
export interface PickerChoice {
  name: string;
  description?: string;
  /** The one picked now. */
  selected: boolean;
  /** Where in `name` the search matched: [start, end). */
  match?: [number, number];
}

/** One choice of a segmented picker; the focused one is drawn highlighted. */
export interface PickerSegment {
  text: string;
  focused: boolean;
  /** Drawn right of the model (`h:on  rw  [model]  think:high`); the others
   *  left of it, in the order given. */
  after?: boolean;
  /** The value cannot take effect as is (read-only on a backend that cannot
   *  enforce it): drawn dim with a `!`. */
  muted?: boolean;
}

export interface TerminalSession {
  id: string;
  command: string;
  output: string;
  exitCode: number | null;
  done: boolean;
  resolve?: (value: void) => void;
}

// ── Shell-host surface ───────────────────────────────────────────

/**
 * Capabilities the shell host adds to the extension context, exposed
 * on the nested `ctx.shell` field. Available only when the TUI shell
 * frontend is loaded; under headless backends these methods are silent
 * no-ops (bus emits with no listeners).
 */
export interface ShellSurface {
  /** Routes named render streams ("agent", "query", "status", or any
   *  extension-defined name) to terminal surfaces. Frontends register
   *  default surfaces during activation; extensions can `redirect()`
   *  to capture output. Shell-scoped because today only the TUI uses
   *  it — bus events are the wire for other frontends. */
  compositor: Compositor;

  /** Override color palette slots for theming. */
  setPalette: (overrides: Partial<ColorPalette>) => void;

  /** Register a delimiter-based content transform (e.g. $$...$$ → image). */
  createBlockTransform: (opts: BlockTransformOptions) => void;
  /** Register a fenced block transform (e.g. ```lang...``` → code-block). */
  createFencedBlockTransform: (opts: FencedBlockTransformOptions) => void;

  /** Wrap an input mode's `onSubmit`. Lets extensions transform queries
   *  on the way to the agent (logging, redaction, vetoing). The mode
   *  must already be registered via the `input-mode:register` bus event. */
  adviseInputMode: (
    id: string,
    advisor: (
      next: (query: string, bus: EventBus) => void,
      query: string,
      bus: EventBus,
    ) => void,
  ) => () => void;

  /** Create a remote session that routes agent output to a surface and
   *  optionally accepts queries. Handles compositor routing, shell
   *  lifecycle advisors, and chrome suppression. */
  createRemoteSession: (opts: RemoteSessionOptions) => RemoteSession;
}

/** Substrate + shell surface. Use this when an extension only touches
 *  shell features (themes, palette, transforms) and doesn't need the
 *  agent surface. */
export type ShellContext = CoreContext & { shell: ShellSurface };

// ── Extension-facing context ─────────────────────────────────────

/**
 * What extension `activate()` functions receive. Substrate (`CoreContext`)
 * + slash-command registration + host surfaces, which are **optional**
 * because hosts attach them on activation: under headless backends
 * `ctx.shell` is undefined; under bridge backends `ctx.agent` may be
 * undefined too. Extensions guard with `ctx.shell?.foo()` /
 * `if (!ctx.agent) return;`, or type their parameter as the narrower
 * `AgentContext` / `ShellContext` to declare host requirements (those
 * variants make the surface non-optional). When both hosts are required,
 * intersect them at the use site: `ctx: AgentContext & ShellContext`.
 */
export type ExtensionContext = CoreContext & {
  /** `options` lists the argument's choices: run bare, the command opens a menu
   *  over them, and they feed argument autocomplete. */
  registerCommand: (
    name: string,
    description: string,
    handler: (args: string) => Promise<void> | void,
    opts?: { options?: () => import("../extensions/slash-commands/events.js").CommandOption[] },
  ) => void;
  /** Wrap an already-registered command's handler. Name is normalized
   *  (leading `/` optional). */
  adviseCommand: (
    name: string,
    advisor: (
      next: (args: string) => Promise<void> | void,
      args: string,
    ) => Promise<void> | void,
  ) => () => void;
  agent?: AgentSurface;
  shell?: ShellSurface;
};

// ── Shell-host config surface ────────────────────────────────────

export interface ShellConfigSurface {
  /** Shell binary (e.g. /bin/zsh) launched by the PTY frontend. */
  shell?: string;
}

export type ShellConfig = CoreConfig & ShellConfigSurface;

/** The full application config — substrate + agent + shell startup options.
 *  Prefer this in CLI/embedder code; layered names (`CoreConfig`,
 *  `AgentConfig`, `ShellConfig`) are for code that cares about which
 *  host owns which fields. */
export type AppConfig = CoreConfig & import("../agent/host-types.js").AgentConfigSurface & ShellConfigSurface;
