import * as fs from "node:fs";
import * as path from "node:path";
import { LineEditor } from "../utils/line-editor.js";
import { CONFIG_DIR, getSettings } from "../core/settings.js";
import type { EventBus } from "../core/event-bus.js";
import type { QuestInfo } from "../agent/quests.js";
import type { ConversationInfo } from "../agent/conversation-store.js";
import type { InputModeConfig, ModePicker } from "./host-types.js";
import { TuiInputView, promptPrefix } from "./tui-input-view.js";
import { buildQuestRows, firstLine, shortPromptText, type QuestRow } from "./quest-tree.js";
import { relativeTime } from "./relative-time.js";
import type { SidePanelHandle } from "./side-panels.js";
import { charWidth, stripAnsi } from "../utils/ansi.js";
import { palette as p } from "../utils/palette.js";
import { modeColour, modePromptIcon, triggerColour } from "./mode-style.js";

const HISTORY_FILE = path.join(CONFIG_DIR, "input-history");

const LEFT_KEYS = new Set(["\x1b[D", "\x1bOD"]);

/** Keys the prompt picker takes while it is focused (← at the input start).
 *  Esc and Ctrl-C reach it through the editor's "cancel"; any other key
 *  keeps the pick and does what it normally does. */
const PICKER_KEYS: Record<string, "prev" | "next" | "left" | "right" | "enter"> = {
  "\x1b[A": "prev", "\x1bOA": "prev",
  "\x1b[B": "next", "\x1bOB": "next",
  "\x1b[D": "left", "\x1bOD": "left",
  "\x1b[C": "right", "\x1bOC": "right",
  // Enter, also as the kitty keyboard protocol may report it: it must never
  // reach the editor here, where it would submit the line.
  "\r": "enter", "\x1b[13u": "enter",
};

/** Control keys that move the cursor or redraw without changing the line. */
const LINE_KEEPING_CONTROLS = new Set(["\x01", "\x02", "\x05", "\x06", "\x0c"]);

/**
 * Keys that can fill the shell's line with text agent-sh never sees:
 * ↑/↓ and PgUp/PgDn (history), and Esc or Alt-<key> (Alt-. inserts the
 * last argument, Alt-y yanks). Not focus reports, OSC replies or ←/→.
 */
const LINE_FILLING_SEQ = /^\x1b(?:\[[0-9;]*[AB]|O[AB]|\[[56]~|[^[O\]P_^]?)$/u;

/**
 * Keys that, after some typed text, accept fish's autosuggestion (the grey
 * rest of a remembered command): →, End, Ctrl-→/Alt-→, Ctrl-E, Ctrl-F.
 * Elsewhere they only move the cursor.
 */
const SUGGESTION_SEQ = /^\x1b(?:\[[0-9;]*[CF]|O[CF]|\[[48]~)$/;
const SUGGESTION_CONTROLS = new Set(["\x05", "\x06"]);

/**
 * After a lone Esc in bash or zsh, the next key is an Alt key. These leave an
 * empty line empty (move or kill a word, change case, M-> back to the line
 * being edited); any other may fill it (M-. M-_ M-< M-p M-r, completions).
 */
const META_LINE_KEEPING = new Set(["f", "b", "d", "c", "u", "l", "t", ">", "\x7f", "\b"]);

/**
 * fish 4 turns on the kitty keyboard protocol in terminals that have it
 * (Ghostty, kitty, WezTerm, foot). Ctrl and Alt keys and Esc then arrive as
 * CSI <key code>[:alternates] ; <1 + modifier bits> u, not as legacy bytes.
 */
const KITTY_KEY = /^\x1b\[(\d+)[\d:]*(?:;(\d+)[\d:]*)?(?:;[\d:]*)?u$/;

/** The control keys the steer draft's editor takes: Ctrl-A/B/D/E/F/K/U/W and
 *  Backspace. Every other control key is a key of agent-sh, not text. */
const STEER_EDIT_KEYS = new Set(["\x01", "\x02", "\x04", "\x05", "\x06", "\x0b", "\x15", "\x17", "\x7f", "\b"]);

/** A terminal's answer to a query it was asked (OSC 11's background colour,
 *  say): an OSC, DCS, APC or PM string, never anything you typed. */
const TERMINAL_REPLY = /^\x1b[\]P_^]/;

/**
 * The legacy bytes a kitty-protocol key stands for: Ctrl-C → "\x03",
 * Esc → "\x1b", Alt-. → "\x1b.". Undefined when `data` is not one kitty
 * key, null for one with no legacy byte (Ctrl+Shift+x, Super+x…).
 */
function legacyKey(data: string): string | null | undefined {
  const m = KITTY_KEY.exec(data);
  if (!m) return undefined;
  const code = Number(m[1]);
  // Shift 1, Alt 2, Ctrl 4, Super 8…; Caps Lock 64 and Num Lock 128 change nothing here.
  const mods = (Number(m[2] ?? 1) - 1) & ~(64 | 128);
  const key = code === 13 ? "\r" : code === 9 ? "\t" : code === 127 ? "\x7f" : code === 27 ? "\x1b"
    : code >= 32 ? String.fromCodePoint(code) : null;
  if (key === null) return null;
  if (mods === 0) return key;
  if (mods === 2) return `\x1b${key}`;
  if (mods === 4 && code >= 64 && code < 128) return String.fromCharCode(code & 0x1f);
  if (mods === 4 && code === 32) return "\x00";
  return null;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** How long the rest of a cut-off escape sequence may take to arrive. */
const CUT_SEQ_MS = 500;

/** Where the escape sequence at `start` ends: the index after its last
 *  character, or -1 when `data` ends first. */
function sequenceEnd(data: string, start: number): number {
  const next = data[start + 1];
  if (next === undefined) return -1;
  if (next === "[") {
    let i = start + 2;
    while (i < data.length && data.charCodeAt(i) < 0x40) i++;
    return i < data.length ? i + 1 : -1;
  }
  if (next === "O") return start + 2 < data.length ? start + 3 : -1;
  if (next === "]" || next === "P" || next === "_" || next === "^") {
    // OSC/DCS/APC/PM — terminated by BEL or ST (ESC \).
    for (let i = start + 2; i < data.length; i++) {
      if (data[i] === "\x07") return i + 1;
      if (data[i] === "\x1b" && data[i + 1] === "\\") return i + 2;
    }
    return -1;
  }
  return start + 1 + String.fromCodePoint(data.codePointAt(start + 1)!).length;
}

/** Narrow contract between InputHandler and its host (Shell). */
export interface InputContext {
  isForegroundBusy(): boolean;
  getCwd(): string;
  isAgentActive(): boolean;
  writeToPty(data: string): void;
  onCommandEntered(command: string, cwd: string): void;
  /** Ctrl-C reached the shell (see OutputParser.onLineCancelled). */
  onLineCancelled?(): void;
  redrawPrompt(): void;
  freshPrompt(): void;
  /** The shell reads a lone Esc as a prefix for the next key (bash and zsh:
   *  Esc . is Alt-.). fish does not: Esc there leaves the line alone.
   *  Undefined counts as a prefix. */
  escapeIsPrefix?(): boolean;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface InputHandlers {
  define: (name: string, fn: (...a: any[]) => any) => void | (() => void);
  call: (name: string, ...a: any[]) => any;
}

/** One item of the small menu Enter opens on a tree row: what Enter runs. */
interface QuestMenuItem {
  name: string;
  description: string;
  run: () => void;
}

/** The quest tree open under Esc: its rows, the active quest's id, and the
 *  menu Enter opened on a row (null: the tree itself is listed). */
interface QuestTreeState {
  rows: QuestRow[];
  activeId: string;
  menu: { rowIndex: number; items: QuestMenuItem[] } | null;
}

/**
 * `text` fitted to `room` columns with the caret (a code-point index) in
 * view: all of it when it fits, else a window with `…` where text is cut.
 * The window grows out from the caret, backwards first — a shell shows the
 * text just before the caret — so the end of a long draft stays in sight.
 * `caret` is the caret's column in the returned text.
 */
function fitDraft(text: string, caret: number, room: number): { text: string; caret: number } {
  const chars = [...text];
  const n = chars.length;
  const widths = chars.map((ch) => charWidth(ch.codePointAt(0) ?? 0));
  const widthOf = (from: number, to: number): number => {
    let w = 0;
    for (let i = from; i < to; i++) w += widths[i]!;
    return w;
  };
  const at = Math.max(0, Math.min(caret, n));
  if (widthOf(0, n) <= room) return { text, caret: at };

  let from = at;
  let to = at;
  let wide = 0;
  // A mark takes a column of its own on each side text is cut.
  while (from > 0) {
    const marks = (from - 1 > 0 ? 1 : 0) + (to < n ? 1 : 0);
    if (wide + widths[from - 1]! + marks > room) break;
    from--;
    wide += widths[from]!;
  }
  while (to < n) {
    const marks = (from > 0 ? 1 : 0) + (to + 1 < n ? 1 : 0);
    if (wide + widths[to]! + marks > room) break;
    to++;
    wide += widths[to - 1]!;
  }
  let left = from > 0;
  let right = to < n;
  // A single column cannot hold a mark at both ends of an empty window.
  if (left && right && wide + 2 > room) right = false;

  const head = left ? "…" : "";
  return {
    text: head + chars.slice(from, to).join("") + (right ? "…" : ""),
    caret: (left ? 1 : 0) + widthOf(from, at),
  };
}

/**
 * How the window title names a mode: the sign its prompt shows, and its name —
 * left out when that is only the name a mode has without one of its own
 * (`agent ?`), since the key's sign already says it.
 */
function titleMode(mode: InputModeConfig, key: string): { sign: string; label?: string } {
  const plain = mode.trigger === ">" ? null : `agent ${mode.trigger}`;
  const sign = modePromptIcon(mode, key);
  return mode.label === plain || mode.label === "" ? { sign } : { sign, label: mode.label };
}

/** What the agent is asked once a `!!command` is over. It says all of it, since
 *  a key's own system prompt can replace the one that explains results; the
 *  output and the exit status come with it as <shell_events>. */
function watchedQuestion(command: string): string {
  return `I ran \`${command}\`. Say briefly what happened and what it means. ` +
    `If a next command makes sense, stage it for me.`;
}

/** Line editor + shell-passthrough buffer. Delegates rendering to TuiInputView. */
export class InputHandler {
  private ctx: InputContext;
  private lineBuffer = "";
  /** The shell's line may hold text lineBuffer never saw (history recall,
   *  yank, Alt-.): no trigger fires until the line is submitted or killed. */
  private lineUnknown = false;
  /** Inside a bracketed paste (ESC[200~ … ESC[201~): pasted text never triggers. */
  private inPaste = false;
  /** An escape sequence the last read cut off (the shell has it already), and
   *  when that was. */
  private cutSeq = "";
  private cutSeqAt = 0;
  /** A lone Esc reached a shell that reads it as a prefix: the next key is
   *  an Alt key and goes to the shell (see META_LINE_KEEPING). */
  private metaPending = false;
  /** Mode editor text before the current keystroke was applied. */
  private modeTextBefore = "";
  /** Set while ← has focused the prompt info (the model) for ↑/↓. */
  private picking: ModePicker | null = null;
  /** What was typed to search the focused model while picking (see ModePicker.search). */
  private pickerQuery = "";
  private activeMode: InputModeConfig | null = null;
  /** The key `activeMode` was opened with: its trigger or one of its aliases,
   *  which the prompt shows as the icon. */
  private modeKey = "";
  /** The key each mode was last opened with, kept when it reopens by itself
   *  (after a response): the sign you keep seeing is yours. */
  private openedWith = new Map<string, string>();
  private pendingReturnMode: string | null = null;
  /** The mode the running turn was asked in, and the key it was opened with:
   *  a query queued during the turn is asked there when it ends. `watched`:
   *  the turn is about a `!!command`, so a command it stages becomes one too. */
  private turnMode: { id: string; key: string; watched?: boolean } | null = null;
  /** What input-mode:shown said last: the mode the user saw, sign and label
   *  (null at the shell prompt), so the same state is not announced twice. */
  private shownMode: { sign: string; label?: string } | null = null;
  /** What was typed while the turn ran: Enter hands it to the agent as a
   *  steer (see sendSteer); the turn's end drops it or reopens it in the
   *  mode's input. A line editor, so you can go back and fix it. */
  private steerEditor = new LineEditor();
  /** Queries Enter sent during the turn that no backend took: asked as the
   *  next queries of the mode, one per turn end. */
  private queuedQueries: string[] = [];
  /** The mode to open again once a `!command` typed in it is done: its id
   *  and the key it was opened with (see reopenAfterShellCommand). `watch` is
   *  the command of a `!!command`: the mode is then asked about it. */
  private afterShellCommand: { id: string; key: string; editor?: boolean; watch?: string } | null = null;
  /** A shell:command-done was seen since afterShellCommand was set: the next
   *  shell:prompt-ready is the one that brings the mode back. */
  private shellCommandEnded = false;
  private shellCommandTimer: ReturnType<typeof setTimeout> | null = null;
  /** Inside a bracketed paste in a mode's input: pasted text never opens a
   *  mode (firstKeyOpens), it is text like any other. */
  private modeInPaste = false;
  /** The mode whose `/command` is running now (commands run inside the emit),
   *  and the editor command it asked for (input:run-editor). */
  private slashCommand: { mode: InputModeConfig; editor?: string } | null = null;
  private modes = new Map<string, InputModeConfig>();
  private modesById = new Map<string, InputModeConfig>();
  /** Per mode id: takes its submit handler back (input-mode:unregister). */
  private undefineSubmit = new Map<string, () => void>();
  private editor = new LineEditor();
  private autocompleteActive = false;
  private autocompleteIndex = 0;
  private autocompleteItems: { name: string; description: string; active?: boolean; menu?: boolean; edit?: boolean; dim?: boolean }[] = [];
  /** Set while a bare command's choices are open as a menu (see openCommandMenu). */
  private commandMenu = false;
  /** The mode's settings menu (`/settings keys ?`) while ← past the picker's
   *  leftmost choice has it open: Esc in one of its fields and a field set
   *  come back to it; Esc on it closes it. */
  private settingsMenu: string | null = null;
  /** The earlier prompts listed by Esc on an empty agent prompt, newest
   *  first, while that list is open (see openRewindMenu). */
  private rewindMenu: Array<{ id: string; text: string }> | null = null;
  /** The quest tree Esc opened on an empty agent prompt, while it is open
   *  (see openQuestTree). */
  private questTree: QuestTreeState | null = null;
  /** The saved conversations Esc listed on an empty prompt, newest first,
   *  while that list is open (see openConversationsMenu). `back` is set
   *  when the tree's last row opened the list: Esc then returns to that
   *  tree, on the row it opened from. */
  private conversationsMenu: {
    items: ConversationInfo[];
    back?: { rows: QuestRow[]; activeId: string; rowIndex: number };
  } | null = null;
  /** The info line to print when the quest start or switch ash is doing
   *  lands (agent:quest-switched): a switch with a summary is async. */
  private pendingQuestInfo: string | null = null;
  private history: string[] = [];
  private historyIndex = -1;
  private savedBuffer = "";
  private escapeTimer: ReturnType<typeof setTimeout> | null = null;
  private bus: EventBus;
  private handlers: InputHandlers;
  private onShowAgentInfo: () => { info: string; model?: string };
  private view: TuiInputView;

  constructor(opts: {
    ctx: InputContext;
    bus: EventBus;
    handlers: InputHandlers;
    onShowAgentInfo: () => { info: string; model?: string };
    view?: TuiInputView;
  }) {
    this.ctx = opts.ctx;
    this.bus = opts.bus;
    this.handlers = opts.handlers;
    this.onShowAgentInfo = opts.onShowAgentInfo;
    this.view = opts.view ?? new TuiInputView();
    this.loadHistory();

    // The line the pinned footer draws under a running turn (see turnPrompt).
    this.handlers.define("input:turn-prompt", (columns: number) => this.turnPrompt(columns));

    // The quests of the mode the user sees — the open one, or the running
    // turn's — for /side: a backend without quests refuses the side instead
    // of starting one in the wrong conversation. With no mode behind the
    // prompt, the bus is asked directly.
    this.handlers.define("input:side-quests", (): QuestInfo[] | undefined => {
      const mode = this.activeMode ?? (this.turnMode ? this.modesById.get(this.turnMode.id) : undefined);
      if (mode) {
        if (!mode.quests) return undefined;
        try {
          return mode.quests();
        } catch { /* a backend that cannot list them has none */ }
        return undefined;
      }
      const { quests } = this.bus.emitPipe("agent:get-quests", { quests: [] });
      return Array.isArray(quests) && quests.length > 0 ? quests : undefined;
    });

    // `/new`: a new conversation on the backend of the mode it was typed in
    // (keys may ask different backends). With no mode behind it, the active one.
    this.handlers.define("input:new-conversation", (): void => {
      const mode = this.slashCommand?.mode ?? this.activeMode;
      if (mode?.newConversation) mode.newConversation();
      else this.bus.emit("agent:reset-session", { reason: "new" });
    });

    // A `/command` opens a file in an editor: once the command is over, the
    // editor runs at the shell prompt as a `!command` does, and the mode comes
    // back when it closes. False when no /command of a mode is running.
    this.handlers.define("input:run-editor", (command: string): boolean => {
      if (!this.slashCommand) return false;
      this.slashCommand.editor = command;
      return true;
    });

    this.bus.on("config:changed", () => {
      if (this.activeMode) this.drawPrompt();
    });

    this.bus.on("input:redraw", () => {
      if (this.activeMode) this.renderModeInput();
    });

    // A quest start or switch ash completed: say where you are now (the line
    // startSidequest/switchQuest saved), and redraw so the prompt's `side`
    // marker follows. A switch with a summary lands only once the summary is
    // written, so this does not always run inside the initiating emit.
    this.bus.on("agent:quest-switched", () => {
      const message = this.pendingQuestInfo;
      this.pendingQuestInfo = null;
      // With the mode open, the line goes above its prompt (as the mode card
      // does), not after the prompt's text on its row.
      if (message && this.activeMode) {
        this.printCard([`${p.dim}${message}${p.reset}`]);
        return;
      }
      if (message) this.bus.emit("ui:info", { message });
      this.bus.emit("input:redraw", {});
    });

    this.bus.on("input-mode:register", (config) => {
      this.registerMode(config);
    });

    this.bus.on("input-mode:unregister", ({ id }) => {
      this.unregisterMode(id);
    });

    this.bus.on("input-mode:run", ({ id, query }) => {
      this.runInMode(id, query);
    });

    // `!command` from a mode runs at the shell prompt; its end, then the
    // prompt drawn again, bring the mode back (see reopenAfterShellCommand).
    this.bus.on("shell:command-done", () => {
      if (!this.afterShellCommand) return;
      this.shellCommandEnded = true;
      if (this.afterShellCommand.editor || this.afterShellCommand.watch) {
        // The keys typed meanwhile (arrows, Ctrl-R …) were the editor's or the
        // watched command's, not the shell's: its line is as empty as before.
        this.lineUnknown = false;
        this.metaPending = false;
      }
    });

    this.bus.on("shell:prompt-ready", () => {
      const reopen = this.shellCommandEnded ? this.afterShellCommand : null;
      this.shellCommandEnded = false;
      if (reopen) this.reopenAfterShellCommand(reopen);
    });
  }

  private registerMode(config: InputModeConfig): void {
    if (this.modes.has(config.trigger)) {
      this.bus.emit("ui:error", {
        message: `Input mode "${config.id}" cannot register trigger "${config.trigger}" — already taken by "${this.modes.get(config.trigger)!.id}"`,
      });
      return;
    }
    this.modes.set(config.trigger, config);
    for (const alias of config.aliases ?? []) {
      const taken = this.modes.get(alias);
      if (taken) {
        this.bus.emit("ui:error", {
          message: `Input mode "${config.id}" cannot register alias "${alias}" — already taken by "${taken.id}"`,
        });
        continue;
      }
      this.modes.set(alias, config);
    }
    this.modesById.set(config.id, config);
    const undefine = this.handlers.define(`input-mode:${config.id}:submit`, config.onSubmit.bind(config));
    if (typeof undefine === "function") this.undefineSubmit.set(config.id, undefine);
  }

  /** Take mode `id` back. An open mode is left with Esc's path; a mode
   *  registered again under the same id is found by id where it returns. */
  private unregisterMode(id: string): void {
    const config = this.modesById.get(id);
    if (!config) return;
    for (const [key, mode] of this.modes) {
      if (mode === config) this.modes.delete(key);
    }
    this.modesById.delete(id);
    this.undefineSubmit.get(id)?.();
    this.undefineSubmit.delete(id);
    if (this.activeMode === config) this.exitMode();
    this.syncShownMode();
  }

  private loadHistory(): void {
    try {
      const data = fs.readFileSync(HISTORY_FILE, "utf-8");
      this.history = data.split("\n").filter(Boolean)
        .map((l) => l.replace(/\\([\\n])/g, (_, c: string) => c === "n" ? "\n" : "\\"));
    } catch {
    }
  }

  private saveHistory(): void {
    try {
      const { historySize } = getSettings();
      fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
      const lines = this.history.slice(-historySize)
        .map((l) => l.replace(/\\/g, "\\\\").replace(/\n/g, "\\n"));
      fs.writeFileSync(HISTORY_FILE, lines.join("\n") + "\n");
    } catch {
    }
  }

  private drawPrompt(showBuffer = true): void {
    const mode = this.activeMode;
    this.view.drawPrompt({
      showBuffer,
      displayText: this.editor.displayText,
      displayCursor: this.editor.displayCursor,
      indicator: mode?.indicator ?? "●",
      promptIcon: mode ? modePromptIcon(mode, this.modeKey) : "❯",
      iconColor: mode ? modeColour(mode, this.modeKey) : triggerColour(">"),
      agentInfo: this.promptAgentInfo(),
    });
  }

  /** A mode with a selector (agent presets) names its pick; else backend/model. */
  private promptAgentInfo(): { info: string; model?: string } {
    const own = this.activeMode?.promptInfo?.();
    const shown = own !== undefined ? { info: own } : this.onShowAgentInfo();
    // The dim `side` marker while the mode's conversation is in a sidequest:
    // left of the backend/model info, and never a picker segment.
    const side = this.sideMarker(this.activeMode);
    if (!this.picking) {
      if (!side) return shown;
      return { ...shown, info: shown.info ? `${side} ${shown.info}` : side };
    }
    const segments = this.picking.segments?.() ?? [];
    if (!shown.info && segments.length === 0) return side ? { ...shown, info: side } : shown;
    // Focused by ←: the focused choice in reverse video, the others dim,
    // ↕ for the keys that step it. The model is focused when no segment is.
    const mark = (text: string, focused: boolean, muted?: boolean): string => {
      const shownText = muted ? `${text}!` : text;
      return focused ? `\x1b[7m${shownText}\x1b[27m` : `${p.dim}${shownText}${p.reset}`;
    };
    const model = stripAnsi(shown.info).replace(/ ↕$/, "");
    const parts = [
      ...(side ? [side] : []),
      ...segments.filter((s) => !s.after).map((s) => mark(s.text, s.focused, s.muted)),
    ];
    if (model) parts.push(mark(model, !segments.some((s) => s.focused)));
    for (const s of segments.filter((s) => s.after)) parts.push(mark(s.text, s.focused, s.muted));
    const search = this.pickerQuery ? `${p.dim} ⌕ ${p.reset}${this.pickerQuery}` : "";
    return { ...shown, info: `${parts.join("  ")}${p.dim} ↕${p.reset}${search}` };
  }

  /** The dim `side` marker while the mode's own conversation is in a
   *  sidequest (its active quest is not main). Undefined when the mode has
   *  no quests hook, the backend did not answer, or main is active. */
  private sideMarker(mode: InputModeConfig | null): string | undefined {
    if (!mode?.quests) return undefined;
    let quests: QuestInfo[] | undefined;
    try {
      quests = mode.quests();
    } catch { /* a backend that cannot list them has none */ }
    const active = quests?.find((q) => q.active);
    return active && active.parentId !== null ? `${p.dim}side${p.reset}` : undefined;
  }

  /** While searching in the picker: the models that match, under the prompt. */
  private drawPickerChoices(): void {
    if (!this.picking || !this.pickerQuery) return;
    const choices = this.picking.choices?.() ?? [];
    this.view.drawAutocomplete({
      items: choices.map((c) => ({ name: c.name, description: c.description ?? "", ...(c.match ? { match: c.match } : {}) })),
      selected: Math.max(0, choices.findIndex((c) => c.selected)),
      ...this.modeColourNow(),
      footer: choices.length > 0
        ? "type to search · ↑↓ pick · ⏎ keep · Esc undo"
        : `no model matches "${this.pickerQuery}" · ⌫ to change the search · Esc undo`,
    });
  }

  /** The open mode's colour for the menu drawn under the prompt, if a mode is open. */
  private modeColourNow(): { color?: string } {
    return this.activeMode ? { color: modeColour(this.activeMode, this.modeKey) } : {};
  }

  /** Enter in the picker: the mode's card above the prompt, if it has one. */
  private printCard(lines: string[]): void {
    if (lines.length === 0) return;
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.view.printAbove(lines);
      this.drawPrompt();
    } finally {
      this.view.endFrame();
    }
  }

  private redrawModePrompt(): void {
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.drawPrompt();
      this.drawPickerChoices();
    } finally {
      this.view.endFrame();
    }
  }

  private historyPrev(): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === -1) {
      this.savedBuffer = this.editor.text;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex--;
    }
    this.editor.setText(this.history[this.historyIndex]!);
    this.redrawModePrompt();
  }

  private historyNext(): void {
    if (this.historyIndex === -1) return;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      this.editor.setText(this.history[this.historyIndex]!);
    } else {
      this.historyIndex = -1;
      this.editor.setText(this.savedBuffer);
    }
    this.redrawModePrompt();
  }

  handleInput(data: string): void {
    const intercepted = this.bus.emitPipe("input:intercept", { data, consumed: false });
    if (intercepted.consumed) return;

    // Under the kitty keyboard protocol (fish 4 in Ghostty and others) a
    // Ctrl key arrives as CSI <code>;5u: read it as its legacy byte here.
    const legacy = legacyKey(data);
    const key = typeof legacy === "string" ? legacy : data;

    if (this.ctx.isAgentActive()) {
      this.handleSteerKey(data, key);
      return;
    }

    if (key.length === 1 && key.charCodeAt(0) < 32) {
      const code = key.charCodeAt(0);
      // Ctrl-T (thinking on/off) and Ctrl-O (output mode) are keys of
      // agent-sh even with a mode open: never typed into its line.
      if (code === 0x14 || code === 0x0f) {
        this.bus.emit("input:keypress", { key });
        return;
      }
      if (!this.activeMode && code !== 0x0d && code !== 0x03 && code !== 0x04 && code !== 0x09) {
        this.bus.emit("input:keypress", { key });
      }
    }

    if (this.activeMode) {
      this.handleModeInput(data);
      return;
    }

    for (let i = this.cutSeq ? this.resumeSequence(data) : 0; i < data.length; i++) {
      // A whole character: each write to the shell is encoded on its own, so
      // the two halves of an emoji must go out together.
      const ch = String.fromCodePoint(data.codePointAt(i)!);
      i += ch.length - 1;

      if (this.inPaste && ch !== "\x1b") {
        // Pasted text, line breaks included, lands on the shell's line
        // without running anything (the shell enabled bracketed paste).
        if (!this.ctx.isForegroundBusy()) this.lineBuffer += ch === "\r" ? "\n" : ch;
        this.ctx.writeToPty(ch);
      } else if (ch === "\x1b") {
        // Forward whole escape sequence as a unit — otherwise payload bytes
        // (e.g. OSC color-query response) can leak into lineBuffer.
        const end = sequenceEnd(data, i);
        if (end === -1 && this.keepCutSequence(data.slice(i))) {
          this.ctx.writeToPty(data.slice(i));
          return;
        }
        const seq = data.slice(i, end === -1 ? i + 2 : end);
        i += seq.length - 1;
        this.applySequence(seq);
        this.ctx.writeToPty(seq);
      } else if (this.metaPending) {
        // The key after a lone Esc: the shell reads both as one Alt key.
        this.metaPending = false;
        if (!META_LINE_KEEPING.has(ch)) this.lineUnknown = true;
        this.ctx.writeToPty(ch);
      } else {
        const mode = this.modes.get(ch);
        // Only a lone keystroke triggers: never pasted text (bracketed or a
        // multi-char chunk), and never on a line the shell may already fill.
        if (mode && data.length === 1 && this.lineBuffer === "" && !this.lineUnknown
          && !this.ctx.isForegroundBusy()) {
          this.openMode(mode, ch);
          return;
        }
        this.trackKey(ch);
        this.ctx.writeToPty(ch);
      }
    }
  }

  /** What a whole escape sequence does here; its bytes go to the shell anyway. */
  private applySequence(seq: string): void {
    if (seq === PASTE_START) this.inPaste = true;
    else if (seq === PASTE_END) this.inPaste = false;
    else this.trackSequence(seq);
  }

  /**
   * The read ended inside an escape sequence: remember the piece, for the next
   * read to finish. False when it is a key of its own (Esc, Alt-[, Alt-O) or,
   * inside a paste, anything but the start of the paste's end.
   */
  private keepCutSequence(piece: string): boolean {
    if (this.inPaste ? !PASTE_END.startsWith(piece) : piece.length === 2) return false;
    this.cutSeq = piece;
    this.cutSeqAt = Date.now();
    // Most likely the Esc key: it counts as one until the next read says else.
    if (piece === "\x1b" && !this.inPaste) this.trackSequence(piece);
    return true;
  }

  /** Finish the sequence the last read cut off. The shell has its first piece
   *  already and gets the rest here. Returns how much of `data` belonged to it. */
  private resumeSequence(data: string): number {
    const piece = this.cutSeq;
    this.cutSeq = "";
    const joined = piece + data;
    if (this.inPaste) {
      if (!joined.startsWith(PASTE_END) && !PASTE_END.startsWith(joined)) return 0;
    } else {
      // A sequence that never ends must not take the keys typed later, and
      // after the Esc key only a chunk that no key sends continues one.
      if (Date.now() - this.cutSeqAt > CUT_SEQ_MS) return 0;
      if (piece === "\x1b" && !(data[0] === "[" && data.length > 1)) return 0;
    }
    const end = sequenceEnd(joined, 0);
    const taken = end === -1 ? data.length : end - piece.length;
    this.ctx.writeToPty(data.slice(0, taken));
    if (end === -1) {
      this.cutSeq = joined;
      this.cutSeqAt = Date.now();
    } else {
      this.metaPending = false;
      this.applySequence(joined.slice(0, end));
    }
    return taken;
  }

  /**
   * A key typed while a turn runs: it edits the steer draft (the same line
   * editor a mode's input has: ←/→, Home/End, Ctrl-A/E/U/K/W, Delete, Alt-…),
   * Enter hands the draft to the agent (see sendSteer), Esc takes it back,
   * Ctrl-C drops it with the turn. Nothing reaches the shell or a mode's
   * editor, and a terminal's own replies never become text.
   */
  private handleSteerKey(data: string, key: string): void {
    if (key === "\x03") {
      this.clearSteerDraft();
      this.bus.emit("agent:cancel-request", {});
      return;
    }
    if (key === "\r" || key === "\n") {
      const text = this.steerEditor.text.trim();
      if (text) {
        const side = this.parseSideCommand(text);
        if (side) { this.runSideCommand(side); return; }
        this.sendSteer(text);
      }
      return;
    }
    if (key === "\x1b") {
      // A lone Esc, also as the kitty protocol reports it: the draft goes.
      // On an empty line, the side panel shown last opens again (/side).
      if (this.steerEditor.text === "") {
        try { this.handlers.call("side:reopen-last"); } catch { /* no side panels */ }
        return;
      }
      this.clearSteerDraft();
      return;
    }
    if (TERMINAL_REPLY.test(data)) return;
    if (key.length === 1 && (key.charCodeAt(0) < 0x20 || key === "\x7f") && !STEER_EDIT_KEYS.has(key)) {
      // Any other control key does here what it does elsewhere (e.g. Ctrl-T).
      this.bus.emit("input:keypress", { key });
      return;
    }
    // Typed text, many keys in one chunk, a paste, a cursor move or a
    // kitty-protocol key: all of it is the editor's business.
    const actions = this.steerEditor.feed(data);
    let changed = false;
    for (const act of actions) {
      if (act.action === "changed") {
        changed = true;
      } else if (act.action === "submit") {
        // Enter reached the editor itself (a chunk holding it): as above.
        const text = this.steerEditor.text.trim();
        if (text) {
          const side = this.parseSideCommand(text);
          if (side) this.runSideCommand(side);
          else this.sendSteer(text);
          changed = false;
        }
      } else if (act.action === "cancel") {
        this.clearSteerDraft();
        changed = false;
      }
      // ↑/↓, history, tab and delete-empty have nothing to do in a draft.
    }
    if (changed) this.emitSteerDraft();
  }

  /** Enter during a turn: the draft goes to the agent as a steer. A backend
   *  that takes it (ash) says agent:steer-queued inside the emit; one that
   *  ignores agent:steer leaves the text queued here, asked when the turn
   *  ends (see handleProcessingDone). A mode with queueNotSteer never steers:
   *  only the first of two agents would get it, so the text waits as the next
   *  question for both. */
  private sendSteer(text: string): void {
    this.steerEditor.clear();
    const turnMode = this.turnMode ? this.modesById.get(this.turnMode.id) : undefined;
    if (turnMode?.queueNotSteer) {
      this.queuedQueries.push(text);
      this.emitSteerDraft();
      return;
    }
    let taken = false;
    const onQueued = (): void => { taken = true; };
    this.bus.on("agent:steer-queued", onQueued);
    try {
      this.bus.emit("agent:steer", { text });
    } finally {
      this.bus.off("agent:steer-queued", onQueued);
    }
    if (!taken) this.queuedQueries.push(text);
    this.emitSteerDraft();
  }

  private emitSteerDraft(): void {
    this.bus.emit("input:steer-draft", { text: this.steerEditor.text, queued: this.queuedQueries.length });
  }

  /** `/side …` typed while a turn runs is a command, not a steer — it must
   *  not reach main. The command and its args when `text` is exactly that
   *  one-line command, else null. */
  private parseSideCommand(text: string): { name: string; args: string } | null {
    if (text.includes("\n")) return null;
    if (text === "/side") return { name: "/side", args: "" };
    if (text.startsWith("/side ")) return { name: "/side", args: text.slice("/side ".length).trim() };
    return null;
  }

  /** Run a `/side` command typed during a turn: the draft goes and the
   *  command runs (it refuses itself on a backend without quests); nothing
   *  is steered into main or queued here. */
  private runSideCommand(cmd: { name: string; args: string }): void {
    this.steerEditor.clear();
    this.emitSteerDraft();
    this.bus.emit("command:execute", cmd);
  }

  /** Drop the draft (sent, cancelled, or with the turn) and say so. */
  private clearSteerDraft(): void {
    if (this.steerEditor.text === "") return;
    this.steerEditor.clear();
    this.emitSteerDraft();
  }

  /**
   * The line a turn's pinned footer draws: the prompt of the mode the turn
   * was asked in, then the steer draft, both fitted to `columns` so the line
   * never wraps and the caret stays in view. null when no turn asked from a
   * mode runs, or that mode is gone.
   */
  private turnPrompt(columns: number): { line: string; cursor: number } | null {
    const turn = this.turnMode;
    const mode = turn ? this.modesById.get(turn.id) : undefined;
    if (!turn || !mode) return null;
    const own = mode.promptInfo?.();
    const iconColor = modeColour(mode, turn.key);
    const info = typeof own === "string" ? { info: own } : this.onShowAgentInfo();
    const side = this.sideMarker(mode);
    const prefix = promptPrefix({
      agentInfo: side ? { info: info.info ? `${side} ${info.info}` : side } : info,
      indicator: mode.indicator ?? "●",
      promptIcon: modePromptIcon(mode, turn.key),
      iconColor,
    });
    // One column stays free, so the line never lands on the terminal's last.
    const room = Math.max(1, columns - 1 - prefix.width);
    // The draft as drawn (pastes as labels), a line break on this one line.
    const draft = this.steerEditor.displayText.replace(/\n/g, "↵");
    const caret = [...draft.slice(0, this.steerEditor.displayCursor)].length;
    const fitted = fitDraft(draft, caret, room);
    return {
      line: prefix.text + iconColor + fitted.text + p.reset,
      cursor: prefix.width + fitted.caret,
    };
  }

  /** Mirror what one legacy key does to the shell's line (lineBuffer, lineUnknown). */
  private trackKey(ch: string): void {
    if (ch === "\x1b") {
      // A lone Esc changes nothing by itself; in bash and zsh it makes the
      // next key an Alt key.
      if (this.ctx.escapeIsPrefix?.() ?? true) this.metaPending = true;
      return;
    }
    if (ch === "\r" || ch === "\n") {
      if (this.lineBuffer.trim()) {
        this.ctx.onCommandEntered(this.lineBuffer.trim(), this.ctx.getCwd());
      }
      this.lineBuffer = "";
      this.lineUnknown = false;
    } else if (ch === "\x7f" || ch === "\b") {
      this.lineBuffer = this.lineBuffer.replace(/.$/su, "");
    } else if (ch === "\x03" || ch === "\x04") {
      this.lineBuffer = "";
      this.lineUnknown = false;
      if (ch === "\x03") {
        this.ctx.onLineCancelled?.();
        // The shell is idle, so a `!command` still waited for never started (an
        // open quote): the next command to end is another one.
        if (!this.ctx.isForegroundBusy()) this.afterShellCommand = null;
      }
    } else if (ch === "\x0b" || ch === "\x15") {
      // Ctrl-K / Ctrl-U: shell kills the line; mirror so lineBuffer stays in sync.
      this.lineBuffer = "";
      if (ch === "\x15") this.lineUnknown = false;
    } else if (ch.charCodeAt(0) < 32 && ch !== "\t") {
      // Ctrl-P/N/R/Y and friends recall or insert text the shell owns;
      // Ctrl-E/Ctrl-F after typed text accept fish's autosuggestion.
      const fills = SUGGESTION_CONTROLS.has(ch) ? this.lineBuffer !== "" : !LINE_KEEPING_CONTROLS.has(ch);
      if (fills) this.lineUnknown = true;
    } else if (!this.ctx.isForegroundBusy()) {
      this.lineBuffer += ch;
    }
  }

  /** Mirror what an escape sequence (a key, or a terminal reply) does to the line. */
  private trackSequence(seq: string): void {
    if (seq === "\x1b") {
      this.trackKey(seq);
      return;
    }
    // Any other sequence after a lone Esc (Esc ↑): the shell's line is
    // judged by the sequence itself.
    this.metaPending = false;
    const key = legacyKey(seq);
    if (key !== undefined) {
      // A kitty-protocol key: a lone legacy key is tracked as that key;
      // Alt+key and keys without a legacy byte may change the line.
      if (key !== null && key.length === 1) this.trackKey(key);
      else this.lineUnknown = true;
      return;
    }
    if (LINE_FILLING_SEQ.test(seq) || (this.lineBuffer !== "" && SUGGESTION_SEQ.test(seq))) {
      this.lineUnknown = true;
    }
  }

  /**
   * Tell the shell which agent mode the user sees now — the open one, else the
   * one whose turn is running, else none — so the window title can name it.
   * Only a change is said (its sign or label), and a listener's fault never
   * comes back out of the path that changed the mode.
   */
  private syncShownMode(): void {
    const mode = this.activeMode ?? (this.turnMode ? this.modesById.get(this.turnMode.id) : undefined);
    const key = this.activeMode ? this.modeKey : this.turnMode?.key ?? "";
    const next = mode ? titleMode(mode, key) : null;
    const prev = this.shownMode;
    if (next === null ? prev === null : prev !== null && next.sign === prev.sign && next.label === prev.label) return;
    this.shownMode = next;
    try {
      this.bus.emit("input-mode:shown", { mode: next });
    } catch { /* the bus reports its listeners' faults; nothing throws out of here */ }
  }

  /** Make `mode` the active one, opened with `key` (its trigger by default,
   *  else an alias; without a key, the key it was last opened with). */
  private setActiveMode(mode: InputModeConfig, key?: string): void {
    const openedBy = key ?? this.openedWith.get(mode.id) ?? mode.trigger;
    this.openedWith.set(mode.id, openedBy);
    this.modeKey = openedBy;
    this.activeMode = mode;
    this.modeTextBefore = "";
    this.modeInPaste = false;
    this.picking = null;
    this.settingsMenu = null;
    this.editor.clear();
    this.syncShownMode();
  }

  /** Switch to the mode `key` opens, as typing that key into an empty prompt
   *  does: a fresh prompt drawn with the key's sign. */
  private switchModeTo(mode: InputModeConfig, key: string): void {
    this.view.beginFrame();
    try {
      this.dismissAutocomplete();
      this.view.clearPromptArea();
      this.setActiveMode(mode, key);
      this.drawPrompt(false);
    } finally {
      this.view.endFrame();
    }
  }

  private enterMode(mode: InputModeConfig, key?: string): void {
    this.setActiveMode(mode, key);
    this.view.enableModeKeys();
    // The trigger keystroke reached the pty before mode detection (the raw
    // path mirrors every char), so the shell now holds a bare quote/comment
    // on its line — fish would execute it as a phantom command when a
    // newline later reaches the pty. Clear its line first: Ctrl-U (\x15)
    // erases whatever is pending without submitting, for bash/zsh/fish.
    this.ctx.writeToPty("\x15");
    this.drawPrompt(false);
  }

  /** The user opened `mode` with `key` (its trigger keystroke, or a query
   *  handed over by input-mode:run): the rest of the system takes the folder
   *  its prompt works in now. A mode that comes back by itself (after an
   *  answer, a /command or a !command) is the same prompt: it calls
   *  enterMode directly. */
  private openMode(mode: InputModeConfig, key?: string): void {
    this.enterMode(mode, key);
    this.bus.emit("input-mode:activate", { id: mode.id, key: this.modeKey });
  }

  private exitMode(): void {
    this.dismissAutocomplete();
    this.commandMenu = false;
    this.picking = null;
    this.settingsMenu = null;
    this.activeMode = null;
    this.editor.clear();
    this.view.disableModeKeys();
    this.view.clearPromptArea();
    this.view.resetCursor();
    this.printPrompt();
    this.syncShownMode();
  }

  printPrompt(): void {
    this.ctx.redrawPrompt();
  }

  /** Leave the open mode and hand `query` to it: a `/command`, `!command` or
   *  `!!command` (modes with shellEscape), or a query for the mode's onSubmit.
   *  `watched`: the query is the question that follows a `!!command`. */
  private submitQuery(query: string, watched = false): void {
    this.view.clearAutocomplete();
    this.view.clearPromptArea();
    this.view.disableModeKeys();
    const currentMode = this.activeMode!;
    const currentKey = this.modeKey;
    const settings = this.settingsMenu;
    this.settingsMenu = null;
    this.activeMode = null;
    this.editor.clear();
    this.view.resetCursor();
    this.dismissAutocomplete();
    const watch = query.startsWith("!!");
    const shellCommand = currentMode.shellEscape && query.startsWith("!") && !query.includes("\n")
      ? query.slice(watch ? 2 : 1).trim() : "";
    if (shellCommand) {
      // The mode comes back when the command is over; a terminal-only one
      // leaves you at the shell, as after an answer, unless it is to be asked.
      this.afterShellCommand = currentMode.leaveAfterAnswer?.() && !watch
        ? null : { id: currentMode.id, key: currentKey, ...(watch ? { watch: shellCommand } : {}) };
      // Back at the shell prompt, the command runs there as if typed.
      this.printPrompt();
      this.bus.emit("input-mode:shell-command", { id: currentMode.id, command: shellCommand });
      this.ctx.onCommandEntered(shellCommand, this.ctx.getCwd());
      this.ctx.writeToPty(`${shellCommand}\r`);
    } else if (query && query.startsWith("/") && !query.includes("\n")) {
      const spaceIdx = query.indexOf(" ");
      const name = spaceIdx === -1 ? query : query.slice(0, spaceIdx);
      const args = spaceIdx === -1 ? "" : query.slice(spaceIdx + 1).trim();
      const running: { mode: InputModeConfig; editor?: string } = { mode: currentMode };
      this.slashCommand = running;
      try {
        this.bus.emit("command:execute", { name, args });
      } finally {
        this.slashCommand = null;
      }
      if (running.editor) {
        this.afterShellCommand = currentMode.returnToSelf
          ? { id: currentMode.id, key: currentKey, editor: true } : null;
        this.printPrompt();
        // Not something you ran: the agent does not see it, and the space
        // keeps it out of the shell's history (fish; bash and zsh when set so).
        this.bus.emit("shell:user-exec-exclude-next", {});
        this.ctx.onCommandEntered(running.editor, this.ctx.getCwd());
        this.ctx.writeToPty(` ${running.editor}\r`);
        this.syncShownMode();
        return;
      }
      // The command may have registered the mode again (/settings keys changing a
      // key) or taken it away: return to it by id.
      const again = currentMode.returnToSelf ? this.modesById.get(currentMode.id) : undefined;
      if (again) {
        this.enterMode(again);
        // A field set in the settings ← opened: back to them, on that field.
        if (settings && query.startsWith(`${settings} `)) {
          const field = query.slice(settings.length + 1).split(/\s+/)[0];
          if (this.openCommandMenu(settings, `${settings} ${field}`)) this.settingsMenu = settings;
        }
      } else {
        this.ctx.freshPrompt();
      }
    } else if (query) {
      this.pendingReturnMode = currentMode.returnToSelf && !currentMode.leaveAfterAnswer?.()
        ? currentMode.id : null;
      // What you type while this turn runs belongs to this mode, and a query
      // queued during it is asked here (see handleProcessingDone).
      this.turnMode = { id: currentMode.id, key: currentKey, ...(watched ? { watched } : {}) };
      // What is drawn for the query (its box) carries the prompt's sign.
      this.bus.emit("input-mode:query", {
        id: currentMode.id,
        promptIcon: modePromptIcon(currentMode, currentKey),
        color: modeColour(currentMode, currentKey),
      });
      this.handlers.call(`input-mode:${currentMode.id}:submit`, query, this.bus);
    } else {
      this.exitMode();
    }
    this.syncShownMode();
  }

  /** input-mode:run: open the mode and submit `query` in it, as if typed
   *  (not saved in the input history). Only from an idle, empty shell
   *  prompt: never over a running command, an agent turn, or your typing. */
  private runInMode(id: string, query: string): void {
    const mode = this.modesById.get(id);
    if (!mode || !query.trim() || this.activeMode || this.lineBuffer !== "" || this.lineUnknown || this.inPaste
      || this.ctx.isForegroundBusy() || this.ctx.isAgentActive()) return;
    this.openMode(mode);
    this.submitQuery(query.trim());
  }

  /** Called when agent processing completes. Returns true if the input
   *  handler re-entered a mode (so caller should skip shell prompt). With
   *  `prefill`, the mode's input holds that text, cursor at the end, as if
   *  typed (a staged command: `!command`, Enter runs it; `!!command` when the
   *  turn was about one, so the agent looks at that one too). What you typed
   *  during the turn wins over `prefill`, and a query queued during it is
   *  asked now instead (the command then has no line to wait in). */
  handleProcessingDone(prefill?: string): boolean {
    const turn = this.turnMode;
    this.turnMode = null;
    // A query Enter sent during the turn that the backend did not take: ask
    // it now, in the mode the turn came from — even a terminal-only one.
    const next = this.queuedQueries[0];
    const queuedMode = next === undefined ? undefined : this.modesById.get(turn?.id ?? this.pendingReturnMode ?? "");
    if (next !== undefined && queuedMode) {
      this.queuedQueries.shift();
      this.pendingReturnMode = null;
      this.steerEditor.clear();
      this.enterMode(queuedMode, turn?.key);
      this.emitSteerDraft();
      this.submitQuery(next);
      this.syncShownMode();
      return true;
    }
    const draft = this.steerEditor.text;
    if (this.pendingReturnMode) {
      const mode = this.modesById.get(this.pendingReturnMode);
      this.pendingReturnMode = null;
      if (mode) {
        this.enterMode(mode);
        this.clearSteerDraft();
        const text = draft || (prefill && turn?.watched ? `!${prefill}` : prefill);
        if (text) {
          this.editor.setText(text);
          this.modeTextBefore = text;
          this.drawPrompt();
        }
        this.syncShownMode();
        return true;
      }
    }
    // Nowhere to put it: the draft goes with the turn.
    this.clearSteerDraft();
    this.syncShownMode();
    return false;
  }

  /**
   * The shell drew its prompt again after a `!command` typed in a mode: the
   * mode opens again, with the key it was opened with, on an empty input.
   * 50 ms, so the rest of the prompt (right prompt, cursor moves) reaches the
   * terminal first. Nothing is sent to the agent, except after a `!!command`
   * (`watch`): the mode is then asked what happened. Forgotten if anything else
   * happened meanwhile: you typed at the shell prompt, opened a mode, or a
   * command runs there.
   */
  private reopenAfterShellCommand(mode: { id: string; key: string; watch?: string }): void {
    if (this.shellCommandTimer) clearTimeout(this.shellCommandTimer);
    this.shellCommandTimer = setTimeout(() => {
      this.shellCommandTimer = null;
      this.afterShellCommand = null;
      this.shellCommandEnded = false;
      const config = this.modesById.get(mode.id);
      if (!config || this.activeMode || this.lineBuffer !== "" || this.lineUnknown || this.inPaste
        || this.ctx.isForegroundBusy() || this.ctx.isAgentActive()) return;
      this.enterMode(config, mode.key);
      if (!mode.watch) return;
      this.handlers.call("shell:show-last-command-once");
      this.submitQuery(watchedQuestion(mode.watch), true);
    }, 50);
  }

  private renderModeInput(): void {
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.drawPrompt();
      this.updateAutocomplete();
    } finally {
      this.view.endFrame();
    }
  }

  private updateAutocomplete(): void {
    const buf = this.editor.text;
    let command: string | null = null;
    let commandArgs: string | null = null;
    if (buf.startsWith("/")) {
      const spaceIdx = buf.indexOf(" ");
      if (spaceIdx !== -1) {
        command = buf.slice(0, spaceIdx);
        commandArgs = buf.slice(spaceIdx + 1);
      }
    }
    const { items } = this.bus.emitPipe("autocomplete:request", {
      buffer: buf,
      command,
      commandArgs,
      items: [],
    });
    if (items.length > 0) {
      this.autocompleteItems = items;
      this.autocompleteActive = true;
      if (this.autocompleteIndex >= items.length) this.autocompleteIndex = 0;
      this.drawDropdown();
    } else {
      this.autocompleteActive = false;
      this.autocompleteItems = [];
    }
  }

  /** Draw the dropdown; while completing a command's argument, rows show
   *  just the word being chosen ("swift-1.5", not "/model swift-1.5";
   *  "access", not "/settings keys ? access"). */
  private drawDropdown(): void {
    const buf = this.editor.text;
    const space = buf.lastIndexOf(" ");
    const stripPrefix = buf.startsWith("/") && space !== -1 ? buf.slice(0, space + 1) : undefined;
    this.view.drawAutocomplete({
      items: this.autocompleteItems,
      selected: this.autocompleteIndex,
      stripPrefix,
      ...this.modeColourNow(),
      ...(this.conversationsMenu
        ? { footer: this.conversationsMenu.back ? "⏎ resume · Esc back" : "⏎ resume · Esc leave" }
        : {}),
      ...(this.rewindMenu ? { footer: "⏎ go back to this prompt and edit it · Esc leave" } : {}),
      ...(this.questTree
        ? { footer: this.questTree.menu ? "⏎ choose · Esc back" : "⏎ choose · Esc leave" }
        : {}),
    });
  }

  /**
   * Esc on an empty agent prompt: the earlier prompts of the conversation
   * this mode asks, newest first. Enter takes the conversation back to just
   * before the one picked and puts its text in the input to edit and send
   * again; Esc leaves the mode. False when there is nothing to go back to.
   * A backend with quests (ash) shows the tree instead (see openQuestTree).
   */
  private openRewindMenu(): boolean {
    if (this.openQuestTree()) return true;
    let points: Array<{ id: string; text: string }> = [];
    try {
      points = this.activeMode?.rewindPoints?.() ?? [];
    } catch { /* a backend that cannot list them has none */ }
    if (points.length === 0) {
      // Nothing asked yet in this conversation: the saved ones, when the
      // mode has any. With none, false — Esc leaves the mode, as today.
      return this.openConversationsMenu();
    }
    this.rewindMenu = [...points].reverse();
    this.autocompleteItems = this.rewindMenu.map((point, i) => ({
      name: point.text.split("\n").find((line) => line.trim())?.trim() ?? point.text,
      description: i === 0 ? "your last prompt" : `${i + 1} prompts back`,
    }));
    this.autocompleteActive = true;
    this.autocompleteIndex = 0;
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.drawPrompt();
      this.drawDropdown();
    } finally {
      this.view.endFrame();
    }
    return true;
  }

  /** Enter in the rewind list: back to just before the picked prompt. */
  private applyRewind(): void {
    const point = this.rewindMenu?.[this.autocompleteIndex];
    this.rewindMenu = null;
    this.dismissAutocomplete();
    let ok = false;
    try {
      ok = !!point && this.activeMode?.rewind?.(point.id) !== false;
    } catch (err) {
      this.bus.emit("ui:error", { message: `Could not go back: ${err instanceof Error ? err.message : String(err)}` });
    }
    if (ok && point) this.editor.setText(point.text);
    this.renderModeInput();
  }

  /** The mode's saved conversations, or [] when it has none, cannot list
   *  them, or its backend is not the active one. */
  private savedConversations(mode: InputModeConfig | null): ConversationInfo[] {
    if (!mode?.conversations) return [];
    try {
      return mode.conversations() ?? [];
    } catch { /* a backend that cannot list them has none */ }
    return [];
  }

  /** The saved conversations of this folder the mode's key started, newest
   *  first. Esc on an empty prompt with nothing asked yet opens the list
   *  (false, and Esc leaves the mode as today, when there are none); the
   *  tree's last row opens the same list with `back` set, so Esc returns to
   *  the tree. Enter resumes the picked one; typing closes the list. */
  private openConversationsMenu(back?: { rows: QuestRow[]; activeId: string; rowIndex: number }): boolean {
    const items = this.savedConversations(this.activeMode);
    if (items.length === 0) return false;
    this.conversationsMenu = { items, ...(back ? { back } : {}) };
    this.autocompleteItems = items.map((c) => this.conversationRowItem(c));
    this.autocompleteActive = true;
    this.autocompleteIndex = 0;
    this.redrawDropdown();
    return true;
  }

  /** A saved conversation as a dropdown row: its first prompt's first line,
   *  and when it was updated with its prompts and sidequests. */
  private conversationRowItem(c: ConversationInfo): { name: string; description: string } {
    const prompts = `${c.prompts} ${c.prompts === 1 ? "prompt" : "prompts"}`;
    const sides = c.sidequests > 0 ? `, ${c.sidequests} ${c.sidequests === 1 ? "sidequest" : "sidequests"}` : "";
    return {
      name: firstLine(c.firstPrompt),
      description: `${relativeTime(c.updatedAt, Date.now())} · ${prompts}${sides}`,
    };
  }

  /** Enter in the saved-conversations list: resume the picked one. The mode
   *  stays open on an empty input; agent:conversation-resumed prints where
   *  you stand (the renderer), and the `side` marker follows the resumed
   *  active quest through the quests hook. */
  private applyConversationResume(): void {
    const picked = this.conversationsMenu?.items[this.autocompleteIndex];
    this.dismissAutocomplete();
    if (picked) {
      try {
        this.activeMode?.resumeConversation?.(picked.id);
      } catch (err) {
        this.bus.emit("ui:error", { message: `Could not resume the conversation: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    this.renderModeInput();
  }

  /** Esc on an empty agent prompt, when the mode's backend answers
   *  agent:get-quests: the conversation as a tree — main, its prompts, and
   *  each sidequest under the prompt it forked from. The selection starts
   *  on the row you are on. False when the backend has no quests (the flat
   *  list follows) or the list has no active quest. */
  private openQuestTree(): boolean {
    const mode = this.activeMode;
    if (!mode?.quests) return false;
    let quests: QuestInfo[] | undefined;
    try {
      quests = mode.quests();
    } catch { /* a backend that cannot list them has none */ }
    if (!quests) return false;
    // Nothing asked yet and no sidequests: nothing to show, Esc leaves.
    if (quests.length === 1 && quests[0]!.prompts.length === 0) return false;
    const built = buildQuestRows(quests);
    if (!built) return false;
    const rows = [...built.rows];
    // The last row opens the saved conversations of this folder, when the
    // mode has any (Enter lists them; Esc in that list goes back here).
    if (this.savedConversations(mode).length > 0) {
      rows.push({
        prefix: "", name: "earlier conversations…", description: "",
        dim: true, kind: "conversations", questId: "",
      });
    }
    this.questTree = { rows, activeId: built.activeId, menu: null };
    this.autocompleteItems = rows.map((row) => this.questRowItem(row));
    this.autocompleteActive = true;
    const here = rows.findIndex((row) => row.here);
    this.autocompleteIndex = here >= 0 ? here : 0;
    this.redrawDropdown();
    return true;
  }

  /** A tree row as a dropdown item: the tree lines are part of the name. */
  private questRowItem(row: QuestRow): { name: string; description: string; dim?: boolean } {
    return {
      name: row.prefix + row.name,
      description: row.description,
      ...(row.dim ? { dim: true } : {}),
    };
  }

  /** Draw the prompt and the dropdown as they stand (the tree or a menu). */
  private redrawDropdown(): void {
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.drawPrompt();
      this.drawDropdown();
    } finally {
      this.view.endFrame();
    }
  }

  /** Enter in the quest tree: run the open menu's item, or act on the row —
   *  a prompt row and an ancestor quest row open a small menu, any other
   *  sidequest's row switches into it, the active quest's row closes the tree. */
  private applyQuestTreeEnter(): void {
    const tree = this.questTree;
    if (!tree) return;
    if (tree.menu) {
      const item = tree.menu.items[this.autocompleteIndex];
      if (item) item.run();
      return;
    }
    const row = tree.rows[this.autocompleteIndex];
    if (!row) return;
    if (row.kind === "conversations") {
      // The last row: the saved conversations, listed with Esc going back
      // to this tree, on this row. (None left since the tree opened: stay.)
      const back = { rows: tree.rows, activeId: tree.activeId, rowIndex: this.autocompleteIndex };
      this.questTree = null;
      if (!this.openConversationsMenu(back)) this.questTree = tree;
      return;
    }
    if (row.kind === "quest") {
      if (row.questId === tree.activeId) {
        // The active quest's own row: close the tree, stay in the mode.
        this.dismissAutocomplete();
        this.renderModeInput();
        return;
      }
      if (!row.ancestor) {
        // A side with a panel of its own: while main answers or the side
        // still runs, its panel opens again with its content; when both are
        // idle, switch into it and drop the panel.
        const panel = this.handlers.call("side:panel-for", row.questId) as SidePanelHandle | undefined;
        if (panel) {
          if (this.ctx.isAgentActive() || panel.isRunning()) {
            this.dismissAutocomplete();
            panel.show();
            return;
          }
          panel.drop();
        }
        // Any other sidequest: switch into it and continue it.
        this.switchQuest(row.questId, false, `(sidequest: ${row.shortName ?? row.name})`);
        return;
      }
    }
    this.openQuestRowMenu(tree, row);
  }

  /** Enter on a prompt row or an ancestor quest row: the small menu, in the
   *  same dropdown. Esc in it goes back to the tree. */
  private openQuestRowMenu(tree: QuestTreeState, row: QuestRow): void {
    const items: QuestMenuItem[] = [];
    if (row.kind === "prompt") {
      items.push({
        name: "sidequest from here",
        description: "",
        run: () => this.startSidequest(row.promptId!, row.promptText ?? ""),
      });
      // Going back acts on the active quest, so it is offered only on its prompts.
      if (row.questId === tree.activeId) {
        items.push({
          name: "go back and edit this prompt (forgets what came after)",
          description: "",
          run: () => this.rewindToPrompt(row.promptId!, row.promptText ?? ""),
        });
      }
    } else {
      const name = row.shortName ?? row.name;
      items.push({
        name: `back to ${name} with a summary`,
        description: "",
        run: () => this.switchQuest(row.questId, true, `(back on ${name})`),
      });
      items.push({
        name: `back to ${name}, leave ${name} alone`,
        description: "",
        run: () => this.switchQuest(row.questId, false, `(back on ${name})`),
      });
    }
    tree.menu = { rowIndex: this.autocompleteIndex, items };
    this.autocompleteItems = items.map((item) => ({ name: item.name, description: item.description }));
    this.autocompleteIndex = 0;
    this.redrawDropdown();
  }

  /** "sidequest from here": start a sidequest after this prompt's answer.
   *  The mode stays open on an empty input; agent:quest-switched prints the
   *  info line (wired in the constructor), so a refusal prints only its error. */
  private startSidequest(promptId: string, promptText: string): void {
    this.dismissAutocomplete();
    this.pendingQuestInfo = `(sidequest from: ${shortPromptText(promptText)})`;
    let ok = false;
    try {
      ok = this.activeMode?.questStart?.(promptId) === true;
    } catch (err) {
      this.bus.emit("ui:error", { message: `Could not start a sidequest: ${err instanceof Error ? err.message : String(err)}` });
    }
    if (!ok) this.pendingQuestInfo = null;
    this.renderModeInput();
  }

  /** Switch to quest `id` (with a summary of the side first when `summary`).
   *  The mode stays open on an empty input; the info line prints when
   *  agent:quest-switched lands — a summary makes the switch async. */
  private switchQuest(id: string, summary: boolean, info: string): void {
    this.dismissAutocomplete();
    this.pendingQuestInfo = info;
    let ok = false;
    try {
      ok = this.activeMode?.questSwitch?.(id, summary) === true;
    } catch (err) {
      this.bus.emit("ui:error", { message: `Could not switch quests: ${err instanceof Error ? err.message : String(err)}` });
    }
    if (!ok) this.pendingQuestInfo = null;
    this.renderModeInput();
  }

  /** "go back and edit this prompt": what applyRewind does — back to just
   *  before the prompt, its text in the input to edit and send again. */
  private rewindToPrompt(promptId: string, promptText: string): void {
    this.dismissAutocomplete();
    let ok = false;
    try {
      ok = this.activeMode?.rewind?.(promptId) !== false;
    } catch (err) {
      this.bus.emit("ui:error", { message: `Could not go back: ${err instanceof Error ? err.message : String(err)}` });
    }
    if (ok) this.editor.setText(promptText);
    this.renderModeInput();
  }

  /** Open the mode's settings menu again from one of its fields, on that
   *  field; false (nothing done) when the input is not one of them. */
  private backToSettings(settings: string): boolean {
    const text = this.editor.text;
    if (!text.startsWith(`${settings} `)) return false;
    const field = text.slice(settings.length + 1).split(/\s+/)[0];
    return this.openCommandMenu(settings, field ? `${settings} ${field}` : undefined);
  }

  /**
   * A bare `/command` whose argument has choices (anything answering
   * autocomplete:request for it, e.g. /model, /thinking, /settings) opens
   * those choices as a menu instead of running: ↑↓ move, typing filters,
   * enter runs the command with the pick, esc closes the menu. `select`
   * names the item to start on, else the current setting.
   */
  private openCommandMenu(query: string, select?: string): boolean {
    if (!query.startsWith("/") || query.includes("\n")) return false;
    const space = query.search(/\s/);
    const command = space === -1 ? query : query.slice(0, space);
    const args = space === -1 ? "" : query.slice(space + 1).trim();
    const { items } = this.bus.emitPipe("autocomplete:request", {
      buffer: `${query} `,
      command,
      commandArgs: args ? `${args} ` : "",
      items: [],
    });
    // A bare command opens any choices; one with arguments opens only the
    // next level of its menu (/settings keys ? → its fields), never completions an
    // extension offers for whatever follows.
    if (items.length === 0 || (args && !items.every((it) => it.menu))) return false;
    this.editor.setText(`${query} `);
    this.historyIndex = -1;
    this.autocompleteItems = items;
    this.autocompleteActive = true;
    const selected = select === undefined ? -1 : items.findIndex((it) => it.name === select);
    this.autocompleteIndex = selected >= 0 ? selected : Math.max(0, items.findIndex((it) => it.active));
    this.commandMenu = true;
    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.drawPrompt();
      this.drawDropdown();
    } finally {
      this.view.endFrame();
    }
    return true;
  }

  /** Put the selected item in the input; returns it. */
  private applyAutocomplete(): { name: string; menu?: boolean; edit?: boolean } | undefined {
    if (!this.autocompleteActive || this.autocompleteItems.length === 0) return undefined;
    const selected = this.autocompleteItems[this.autocompleteIndex];
    if (!selected) return undefined;

    // A menu's @ key (/settings keys @) is a choice, not a file to complete.
    const atPos = this.editor.text.lastIndexOf("@");
    const isFileAc = !selected.menu &&
      atPos >= 0 &&
      (atPos === 0 || this.editor.text[atPos - 1] === " ") &&
      !this.editor.text.slice(atPos + 1).includes(" ");

    if (isFileAc) {
      this.editor.setText(
        this.editor.text.slice(0, atPos) + "@" + selected.name);
    } else {
      this.editor.setText(selected.name);
    }

    this.view.beginFrame();
    try {
      this.view.clearAutocomplete();
      this.autocompleteActive = false;
      this.autocompleteItems = [];
      this.autocompleteIndex = 0;

      this.drawPrompt();
      if (isFileAc) this.updateAutocomplete();
    } finally {
      this.view.endFrame();
    }
    return selected;
  }

  private dismissAutocomplete(): void {
    this.rewindMenu = null;
    this.questTree = null;
    this.conversationsMenu = null;
    this.view.clearAutocomplete();
    this.autocompleteActive = false;
    this.autocompleteItems = [];
    this.autocompleteIndex = 0;
  }

  private handleModeInput(data: string): void {
    if (this.escapeTimer) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = null;
    }

    // Track bracketed paste in the mode's input: pasted text is text, never
    // a key that opens another mode.
    if (data.includes("\x1b[200~")) this.modeInPaste = true;
    if (data.includes("\x1b[201~")) this.modeInPaste = false;

    // Ctrl-C (also as the kitty protocol reports it) leaves the mode and drops
    // what was typed. With a picker, a menu or the past prompts open it steps
    // back one level instead, as before; Esc steps back either way.
    if ((legacyKey(data) ?? data) === "\x03" && !this.picking && !this.autocompleteActive && !this.rewindMenu) {
      this.exitMode();
      return;
    }

    if (this.picking) {
      const key = PICKER_KEYS[data];
      if (key) {
        const picker = this.picking;
        // Another switch takes the focus: the search ends, every model is back.
        if ((key === "left" || key === "right") && this.pickerQuery) {
          picker.search?.("");
          this.pickerQuery = "";
        }
        if (key === "prev" || key === "next") picker.cycle(key === "prev" ? -1 : 1);
        // ← past the leftmost choice keeps the picks and opens the mode's
        // settings (/settings keys <key>) in the input.
        else if (key === "left" && !picker.focus?.(-1) && picker.settings) {
          const settings = picker.settings();
          this.picking = null;
          picker.commit?.();
          if (this.openCommandMenu(settings)) {
            this.settingsMenu = settings;
            return;
          }
        }
        // → moves right through the segments; from the rightmost it returns
        // to the input, keeping and saving every pick.
        else if (key === "right" && !picker.focus?.(1)) {
          this.picking = null;
          picker.commit?.();
        }
        else if (key === "enter") {
          this.picking = null;
          picker.commit?.();
          const card = picker.card?.(this.view.columns) ?? [];
          if (card.length > 0) {
            this.printCard(card);
            return;
          }
        }
        this.redrawModePrompt();
        return;
      }
      // Typing while the model is focused searches the models (⌫ takes a
      // letter back); a picker that cannot search lets the key through.
      const typed = [...data].length === 1 && data.charCodeAt(0) >= 0x20 && data !== "\x7f";
      if (typed || ((data === "\x7f" || data === "\b") && this.pickerQuery)) {
        const query = typed ? this.pickerQuery + data : this.pickerQuery.slice(0, -1);
        if (this.picking.search?.(query)) {
          this.pickerQuery = query;
          this.redrawModePrompt();
          return;
        }
      }
    } else if (LEFT_KEYS.has(data) && this.editor.cursor === 0 && !this.autocompleteActive) {
      const picker = this.activeMode?.picker?.(this.modeKey);
      if (picker) {
        this.picking = picker;
        this.pickerQuery = "";
        this.redrawModePrompt();
        return;
      }
    }

    // A mode's firstKeyOpens: the key typed first into the empty prompt opens
    // another mode instead of becoming text (> in the > prompt opens >>).
    // Only a single typed character does this — never pasted text, never an
    // alias's character, never a key a picker or menu is handling.
    const opens = this.activeMode?.firstKeyOpens;
    if (opens && !this.modeInPaste && !this.picking && !this.autocompleteActive
      && data === opens.key && this.editor.text === "") {
      const target = this.modesById.get(opens.mode);
      if (target && target !== this.activeMode) {
        this.switchModeTo(target, target.trigger);
        return;
      }
    }

    this.modeTextBefore = this.editor.text;
    const actions = this.editor.feed(data);

    if (this.editor.hasPendingEscape()) {
      this.escapeTimer = setTimeout(() => {
        this.escapeTimer = null;
        this.modeTextBefore = this.editor.text;
        const flushed = this.editor.flushPendingEscape();
        if (flushed.length > 0) this.processModeActions(flushed);
      }, 50);
    }

    this.processModeActions(actions);
  }

  private processModeActions(actions: ReturnType<typeof this.editor.feed>): void {
    for (const act of actions) {
      if (this.picking) {
        // Esc and Ctrl-C leave the picker with the choice from before ←;
        // Backspace on the empty input only leaves it. Any other key keeps
        // the pick, saves it, and does what it does without the picker.
        const picker = this.picking;
        this.picking = null;
        if (act.action === "cancel") picker.cancel();
        else picker.commit?.();
        this.redrawModePrompt();
        if (act.action === "cancel" || act.action === "delete-empty") return;
      }
      switch (act.action) {
        case "changed": {
          const text = this.editor.text;
          // The first key typed into an empty prompt (not a deletion back
          // down to one character) can be another mode's trigger.
          const firstKey = this.modeTextBefore === "" && text.length === 1;
          this.modeTextBefore = text;
          // Typing closes the lists: earlier prompts, the tree, saved conversations.
          this.rewindMenu = null;
          this.questTree = null;
          this.conversationsMenu = null;
          const switchMode = firstKey ? this.modes.get(text) : undefined;
          if (switchMode && switchMode !== this.activeMode) {
            // A mode whose firstKeyOpens opened this one does not take the
            // key back: > in the >> prompt is text, not a switch back to >.
            const opens = switchMode.firstKeyOpens;
            if (opens && opens.key === text && opens.mode === this.activeMode?.id) {
              this.historyIndex = -1;
              this.autocompleteIndex = 0;
              this.renderModeInput();
              break;
            }
            this.switchModeTo(switchMode, text);
            break;
          }
          this.historyIndex = -1;
          this.autocompleteIndex = 0;
          this.renderModeInput();
          break;
        }

        case "submit": {
          if (this.conversationsMenu) {
            this.applyConversationResume();
            return;
          }
          if (this.questTree) {
            this.applyQuestTreeEnter();
            return;
          }
          if (this.rewindMenu) {
            this.applyRewind();
            return;
          }
          const applied = this.autocompleteActive ? this.applyAutocomplete() : undefined;
          // Use editor.text (not act.buffer) so autocomplete selections take effect.
          const query = this.editor.text.trim();
          if (applied?.edit) {
            // A pick that leaves the rest to type (/settings keys ? label …).
            this.commandMenu = false;
            this.editor.setText(`${query} `);
            this.renderModeInput();
            return;
          }
          // `/` and a key of a mode (/?): the same as typing that key into an
          // empty prompt — never a command, and not kept as one in the history.
          if (query.length === 2 && query.startsWith("/")) {
            const keyed = this.modes.get(query[1]!);
            if (keyed) {
              this.commandMenu = false;
              this.historyIndex = -1;
              if (keyed === this.activeMode) {
                // The open mode's own key: the input empties and it stays.
                this.editor.clear();
                this.renderModeInput();
              } else {
                this.switchModeTo(keyed, query[1]!);
              }
              return;
            }
          }
          if (this.openCommandMenu(query)) return;
          this.commandMenu = false;
          if (query) {
            if (this.history.length === 0 || this.history[this.history.length - 1] !== query) {
              this.history.push(query);
              this.saveHistory();
            }
          }
          this.historyIndex = -1;
          this.savedBuffer = "";
          this.submitQuery(query);
          return;
        }

        case "cancel":
          // Esc steps back one level each time: a row's menu, then the tree
          // (or the list of earlier prompts), then out of the mode.
          if (this.conversationsMenu) {
            const back = this.conversationsMenu.back;
            this.conversationsMenu = null;
            if (back) {
              // Esc in the list the tree's last row opened: back to the
              // tree, on the row the list opened from.
              this.questTree = { rows: back.rows, activeId: back.activeId, menu: null };
              this.autocompleteItems = back.rows.map((row) => this.questRowItem(row));
              this.autocompleteIndex = back.rowIndex;
              this.redrawDropdown();
            } else {
              // Esc in the list Esc opened: leave the mode, as today.
              this.dismissAutocomplete();
              this.exitMode();
            }
            return;
          }
          if (this.questTree) {
            const tree = this.questTree;
            const menu = tree.menu;
            if (menu) {
              // Esc in a row's menu: back to the tree, on the row it opened from.
              tree.menu = null;
              this.autocompleteItems = tree.rows.map((row) => this.questRowItem(row));
              this.autocompleteIndex = menu.rowIndex;
              this.redrawDropdown();
            } else {
              // Esc in the tree: leave the mode, as the flat list does.
              this.dismissAutocomplete();
              this.exitMode();
            }
            return;
          }
          if (this.rewindMenu) {
            this.dismissAutocomplete();
            this.exitMode();
          } else if (this.autocompleteActive) {
            // In the settings ← opened, Esc in a field's values (or a typed
            // filter) goes back to the mode's menu, then closes it.
            const settings = this.commandMenu ? this.settingsMenu : null;
            if (settings && this.editor.text.trim() !== settings && this.backToSettings(settings)) return;
            this.settingsMenu = null;
            this.view.beginFrame();
            try {
              this.dismissAutocomplete();
              // Closing a command menu drops the "/model " it put there.
              if (this.commandMenu) this.editor.clear();
              this.commandMenu = false;
              this.drawPrompt();
            } finally {
              this.view.endFrame();
            }
          } else if (this.editor.text !== "") {
            // Typing a field's value (a label, a prompt): back to the settings.
            if (this.settingsMenu && this.backToSettings(this.settingsMenu)) return;
            this.settingsMenu = null;
            this.editor.clear();
            this.historyIndex = -1;
            this.renderModeInput();
          } else if (this.activeMode?.plainEscape) {
            // A mode's plainEscape: Esc on the empty prompt just leaves — no
            // earlier prompts, no quest tree, no saved conversations.
            this.exitMode();
          } else if (!this.openRewindMenu()) {
            this.exitMode();
          }
          return;

        case "delete-empty":
          this.dismissAutocomplete();
          // A mode's emptyBackspace: Backspace on the empty prompt returns to
          // another mode and emits an event, instead of leaving to the shell
          // (the >> prompt goes back to > and ends the comparison).
          const back = this.activeMode?.emptyBackspace;
          if (back) {
            const target = this.modesById.get(back.mode);
            if (target && target !== this.activeMode) {
              if (back.event) this.bus.emit(back.event, {});
              this.switchModeTo(target, this.openedWith.get(target.id) ?? target.trigger);
              return;
            }
          }
          this.exitMode();
          return;

        case "tab":
          if (this.autocompleteActive && !this.rewindMenu && !this.questTree && !this.conversationsMenu) {
            this.applyAutocomplete();
          }
          break;

        case "arrow-up":
          if (this.autocompleteActive) {
            this.autocompleteIndex =
              this.autocompleteIndex === 0
                ? this.autocompleteItems.length - 1
                : this.autocompleteIndex - 1;
            this.view.beginFrame();
            try {
              this.view.clearAutocomplete();
              this.drawPrompt();
              this.drawDropdown();
            } finally {
              this.view.endFrame();
            }
          } else if (this.activeMode?.onArrow?.(-1)) {
            this.redrawModePrompt();
          } else {
            this.historyPrev();
          }
          break;

        case "arrow-down":
          if (this.autocompleteActive) {
            this.autocompleteIndex =
              this.autocompleteIndex === this.autocompleteItems.length - 1
                ? 0
                : this.autocompleteIndex + 1;
            this.view.beginFrame();
            try {
              this.view.clearAutocomplete();
              this.drawPrompt();
              this.drawDropdown();
            } finally {
              this.view.endFrame();
            }
          } else if (this.activeMode?.onArrow?.(1)) {
            this.redrawModePrompt();
          } else {
            this.historyNext();
          }
          break;

        case "history-prev":
          this.historyPrev();
          break;

        case "history-next":
          this.historyNext();
          break;
      }
    }
  }
}
