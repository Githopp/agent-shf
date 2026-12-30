/**
 * TUI renderer extension.
 *
 * Subscribes to EventBus events and renders agent output to the terminal:
 * bordered markdown responses, spinner, tool call display, streaming
 * command output, error/info messages.
 *
 * Without this extension loaded, agent-sh runs headlessly — PTY
 * passthrough, agent queries, tool execution all function; output is
 * silently dropped. Alternative renderers (web UI, logging, minimal)
 * can subscribe to the same events.
 */
import { settledOutputLine, stripTerminalControls } from "../utils/ansi.js";
import { codeBlockLines } from "../utils/code-block.js";
import { MarkdownRenderer, wrapLine, contentWidthCap } from "../utils/markdown.js";
import { modelDisplayName } from "../utils/model-label.js";
import { DEFAULT_CONTEXT_WINDOW } from "../agent/token-budget.js";
import { createFencedBlockTransform, type FencedBlockTransformHandle } from "../utils/stream-transform.js";
import { palette as p } from "../utils/palette.js";
import {
  renderToolCall,
  renderToolArgs,
  createSpinner,
  formatElapsed,
  SPINNER_FRAMES,
  type SpinnerState,
  type SpinnerOpts,
} from "../utils/tool-display.js";
import { renderDiff } from "../utils/diff-renderer.js";
import { renderBoxFrame } from "../utils/box-frame.js";
import type { DiffResult } from "../utils/diff.js";
import { getSettings } from "../core/settings.js";
import type { ExtensionContext } from "./host-types.js";
import type { BusEvents, ContentBlock } from "../core/event-bus.js";
import type { ToolResultDisplay, ToolResultBody } from "../agent/types.js";
import type { RenderSurface } from "../utils/compositor.js";
import type { OutputMode } from "../extensions/output-mode.js";
import { renderFocusBox, type FocusAnimation } from "./focus-box.js";
import type { DockFrame, TurnDock } from "./turn-dock.js";
import { shortPromptText } from "./quest-tree.js";

/** Encode a PNG buffer as a terminal inline image escape sequence. */
function encodeImageForTerminal(data: Buffer): string | null {
  const b64 = data.toString("base64");
  if (process.env.TERM_PROGRAM === "iTerm.app" || process.env.TERM_PROGRAM === "WezTerm") {
    return `\x1b]1337;File=inline=1;size=${data.length};preserveAspectRatio=1:${b64}\x07`;
  }
  if (process.env.KITTY_WINDOW_ID || process.env.TERM_PROGRAM === "ghostty") {
    const chunks: string[] = [];
    for (let i = 0; i < b64.length; i += 4096) {
      const chunk = b64.slice(i, i + 4096);
      const isLast = i + 4096 >= b64.length;
      chunks.push(i === 0
        ? `\x1b_Gf=100,t=d,a=T,m=${isLast ? 0 : 1};${chunk}\x1b\\`
        : `\x1b_Gm=${isLast ? 0 : 1};${chunk}\x1b\\`);
    }
    return chunks.join("");
  }
  return null;
}

// ── Render state ─────────────────────────────────────────────────
// All mutable TUI state in one place for clarity and future
// migration to a frame-based rendering model.

/** An event a focus stretch drew nowhere, with the time it came. Leaving
 *  focus mid-turn runs the stretch's events through the drawing code again,
 *  each at its own time; they are never re-emitted on the bus — other
 *  extensions listen to these events. */
interface FocusRecordedEvent {
  name: string;
  payload: unknown;
  time: number;
}

interface RenderState {
  // ── Response rendering ──
  renderer: MarkdownRenderer | null;
  hadToolCalls: boolean;
  /** Tracks the last content kind rendered for gap injection. */
  lastContentKind: "text" | "tool" | "diff" | "code" | "info" | null;
  /** Where the response's text stands against the steps clean and think
   *  hide: `fresh` nothing drawn since the response began, `drawn` text or
   *  thinking drawn, `break` a hidden tool ran after it — what comes next
   *  starts a new paragraph instead of running on from the text before. */
  paragraph: "fresh" | "drawn" | "break";

  // ── Spinner ──
  spinner: SpinnerState | null;
  spinnerLabel: string;
  spinnerOpts: SpinnerOpts;
  spinnerInterval: ReturnType<typeof setInterval> | null;
  spinnerStartTime: number;

  // ── Tool output ──
  openTool: { callId: string; title: string; kind?: string; displayDetail?: string } | null;
  /** suggest_command calls drawn as a staged line: their events draw nothing
   *  more (no ✓, no ⎿) — no tool ran. */
  swallowedSuggestCalls: Set<string>;
  /** Commands already drawn as staged in this turn; a repeat draws nothing. */
  suggestedCommands: Set<string>;
  /** Tools whose start line was closed before their complete fired —
   *  their ✓ renders as a labeled ⎿ line instead of inline. */
  pendingToolCompletes: Map<string, { title: string; kind?: string; displayDetail?: string }>;
  /** Tools whose exact arguments `full` drew under their call line: their ✓
   *  needs no label repeating them. */
  argsDrawn: Set<string>;
  currentToolKind: string | undefined;
  toolStartTime: number;
  toolExitCode: number | null;
  commandOutputBuffer: string;
  commandOutputLineCount: number;
  commandOutputOverflow: number;
  commandOverflowLines: string[];

  // ── Thinking ──
  isThinking: boolean;
  showThinkingText: boolean;
  thinkingPending: boolean;

  // ── Steering (typing while the turn runs) ──
  /** What you typed during the turn, waiting for Enter (input:steer-draft). */
  steerDraft: string;
  /** Steers ash queued, minus the ones it has taken up again. */
  steers: number;
  /** Queries the input handler queued: no backend took them. */
  queued: number;

  // ── Footer (the turn dock) ─────────────────────────────────────
  /** The footer is pinned at the bottom of the screen for this turn, and the
   *  spinner lives in it instead of in the output. */
  docked: boolean;
  /** The dock this turn's footer was opened with: `update()` and `close()` go
   *  to it, never to a fresh `turn-dock` lookup (which may say null mid-turn). */
  dock: TurnDock | null;
  /** The footer's redraw: it spins the frame and the timer. */
  dockInterval: ReturnType<typeof setInterval> | null;
  /** When the footer's turn began — the timer it shows. */
  dockStart: number;
  /** When the turn's first query came (0 between turns): the time the usage
   *  line ends with. A message steered in does not restart it. */
  turnStart: number;
  /** The running turn's newest query ("" between turns): the question the
   *  footer's box shows when focus is switched on mid-turn. */
  turnQuery: string;
  /** Frames spun while docked. */
  dockFrame: number;

  // ── Focus ─────────────────────────────────────────────────────
  /** This turn is drawn in `focus`: nothing of it reaches the output while it
   *  runs — the question waits in the footer and the turn is drawn in one
   *  piece when it ends. Set when the turn's dock opens in focus, and
   *  switched mid-turn by `output:mode` (see setOutputMode). */
  focusTurn: boolean;
  /** Every query of the focus turn, oldest first: a steered message is one more. */
  focusQueries: string[];
  /** How many leading focusQueries were drawn above already (the turn began
   *  outside focus): drawFocusTurn skips them, so no box is drawn twice. */
  focusQueriesDrawn: number;
  /** The answer as it stands: text and code blocks, dropped when a tool runs. */
  focusAnswer: ContentBlock[];
  /** Commands the turn staged at the prompt, in the order they were asked for. */
  focusStaged: string[];
  /** What went wrong, drawn under the answer when the turn ends. */
  focusErrors: string[];
  /** The turn was cancelled: say so when it is drawn. */
  focusCancelled: boolean;
  /** The events the current focus stretch held back, each with the time it
   *  came: leaving focus mid-turn replays them (see leaveFocusStretch). */
  focusRecording: FocusRecordedEvent[];
}

function createRenderState(): RenderState {
  return {
    renderer: null,
    hadToolCalls: false,
    lastContentKind: null,
    paragraph: "fresh",
    spinner: null,
    spinnerLabel: "",
    spinnerOpts: {},
    spinnerInterval: null,
    spinnerStartTime: 0,
    openTool: null,
    swallowedSuggestCalls: new Set(),
    suggestedCommands: new Set(),
    pendingToolCompletes: new Map(),
    argsDrawn: new Set(),
    currentToolKind: undefined,
    toolStartTime: 0,
    toolExitCode: null,
    commandOutputBuffer: "",
    commandOutputLineCount: 0,
    commandOutputOverflow: 0,
    commandOverflowLines: [],
    isThinking: false,
    showThinkingText: false,
    thinkingPending: false,
    steerDraft: "",
    steers: 0,
    queued: 0,
    docked: false,
    dock: null,
    dockInterval: null,
    dockStart: 0,
    turnStart: 0,
    turnQuery: "",
    dockFrame: 0,
    focusTurn: false,
    focusQueries: [],
    focusQueriesDrawn: 0,
    focusAnswer: [],
    focusStaged: [],
    focusErrors: [],
    focusCancelled: false,
    focusRecording: [],
  };
}

export default function activate(ctx: ExtensionContext): void {
  const { bus, define } = ctx;
  const compositor = ctx.shell!.compositor;
  const s = createRenderState();

  /** How much of a turn is drawn (the `outputMode` setting): `clean` keeps
   *  the query box, the answer with its code blocks, errors and staged
   *  commands; `think` is `clean` with the thinking text shown; `full` is
   *  `normal` with the thinking text shown. The output-mode extension picks
   *  it and announces it on the bus. */
  let outputMode: OutputMode = getSettings().outputMode ?? "normal";
  /** The modes that show the thinking text whatever Ctrl-T last said. */
  function showsThinking(mode: OutputMode): boolean { return mode === "full" || mode === "think"; }
  /** `s.showThinkingText` before `full` or `think` took it over. */
  let thinkingBeforeShown = s.showThinkingText;
  if (showsThinking(outputMode)) s.showThinkingText = true;
  bus.on("output:mode", ({ mode }) => setOutputMode(mode));

  /** The time the drawing code sees: Date.now(), except while a focus
   *  stretch's recorded events are replayed — then the time the event being
   *  replayed really came, so what it draws (a tool's ✓ duration, the usage
   *  line's time) carries the times it had live, not the replay's. */
  let nowOverride: number | null = null;
  function now(): number { return nowOverride ?? Date.now(); }
  /** True while recorded events are replayed: the fenced transform must not
   *  be flushed then — it holds the live stream's pending text, and flushing
   *  would emit it on the bus ahead of its time. */
  let replaying = false;

  function setOutputMode(mode: OutputMode): void {
    if (mode === outputMode) return;
    const wasShown = showsThinking(outputMode);
    const wasFocus = outputMode === "focus";
    outputMode = mode;
    if (showsThinking(mode)) {
      if (!wasShown) thinkingBeforeShown = s.showThinkingText;
      s.showThinkingText = true;
    } else if (wasShown) {
      // Thinking that was streaming ends under its rule here: the answer
      // must not run on from its last line.
      if (s.showThinkingText && !thinkingBeforeShown && s.isThinking) {
        closeThinkingText();
        startThinkingSpinner();
      }
      s.showThinkingText = thinkingBeforeShown;
    }
    // Focus takes effect at once, mid-turn too — but only with a footer to
    // show the question in; without one it keeps drawing like clean, as today.
    if (mode === "focus" && !wasFocus) enterFocusStretch();
    else if (wasFocus) leaveFocusStretch();
  }

  /** `full` hides nothing: each cut below is skipped, and what does not fit
   *  the width wraps instead of being cut. `normal` and `clean` are as they
   *  were. */
  function showAll(): boolean { return outputMode === "full"; }

  /** `clean` hides the agent's work: no thinking, no tool lines, no tool
   *  output, no diffs, no usage. `focus` draws exactly like it wherever there
   *  is no footer to show the question in (a headless renderer, a redirected
   *  stream, a session whose dock never opened). `think` hides the same,
   *  except the thinking (see hidesThinking). */
  function hidesWork(): boolean { return outputMode === "clean" || outputMode === "focus" || outputMode === "think"; }

  /** `clean` and `focus` draw no thinking at all: neither the text nor the
   *  spinner's "thought" line. */
  function hidesThinking(): boolean { return outputMode === "clean" || outputMode === "focus"; }

  /** How the focus frame moves (`focusAnimation` in settings): `/focus
   *  light|pulse|off` announces the new one on the bus. */
  let focusAnimation: FocusAnimation = getSettings().focusAnimation ?? "light";
  bus.on("output:focus-animation", ({ animation }) => { focusAnimation = animation; });

  /** Track the shell's cwd so path shortening is relative to where the user actually is. */
  let shellCwd = process.cwd();
  bus.on("shell:cwd-change", (e) => { shellCwd = e.cwd; });

  /** A path as you would type it here: relative inside the shell's cwd, else with ~ for home. */
  function shortPath(fp: string): string {
    const home = process.env.HOME;
    if (fp.startsWith(shellCwd + "/")) return fp.slice(shellCwd.length + 1);
    if (home && fp.startsWith(home + "/")) return "~/" + fp.slice(home.length + 1);
    return fp;
  }

  /** Shorthand — get the current agent surface. */
  function out(): RenderSurface { return compositor.surface("agent"); }

  /** Capped width for borders, tool lines, and content — keeps everything aligned.
   *  MarkdownRenderer.writeLine prepends a 2-char indent ("  ") to every line,
   *  so available width for actual content is columns - 2.  Subtract an additional
   *  1 to prevent terminal auto-wrap when a line lands exactly at the right edge. */
  function cappedW(): number { return Math.min(contentCap() + 2, out().columns) - 2 - 1; }

  /** The `contentWidth` setting as a column cap (Infinity = terminal width). */
  function contentCap(): number { return contentWidthCap(getSettings().contentWidth); }

  // Gate: other extensions (e.g. overlay) can advise this to suppress
  // TUI rendering of agent output while they own the display.
  define("tui:should-render-agent", (): boolean => true);
  function shouldRender(): boolean { return ctx.call("tui:should-render-agent"); }

  /** The input mode whose query starts the running turn: its sign, styled
   *  as the prompt shows it, and its colour. The whole turn wears the colour
   *  of the key that asked (the box around the query, the spinner, the rules
   *  around the answer), and the box repeats the sign (`#` for a `#` mode,
   *  not always ❯). It is announced before the backend picks the query up,
   *  and a message steered into the turn belongs to the same mode. */
  let turnMode: { icon: string; color: string } | undefined;
  let announcedMode: { icon: string; color: string } | undefined;
  bus.on("input-mode:query", ({ promptIcon, color }) => {
    announcedMode = { icon: `${color}${p.bold}${promptIcon}${p.reset}`, color };
  });
  /** The running turn's colour; the palette's accent when no input mode is
   *  behind it (a remote session, a script). */
  function turnColour(): string { return turnMode?.color ?? p.accent; }

  // ── Advisable rendering handlers ───────────────────────────────
  // Extensions advise these to customize how the TUI renders content.
  // Each handler receives data and returns rendered strings.

  define("tui:response-border", (position: "top" | "bottom", width: number): string | null => {
    return `${p.dim}${turnColour()}${"─".repeat(width)}${p.reset}`;
  });
  define("tui:response-start", (): void => {});
  define("tui:response-end", (_hadToolCalls: boolean): void => {});

  define("tui:render-info", (message: string): string =>
    `${p.muted}${message}${p.reset}`);

  define("tui:render-error", (message: string): string =>
    `${p.error}Error: ${message}${p.reset}`);

  define("tui:render-usage", (promptTokens: number, completionTokens: number, maxTokens: number): string => {
    const ctxK = (promptTokens / 1000).toFixed(1);
    const maxK = (maxTokens / 1000).toFixed(0);
    const pct = Math.min(100, (promptTokens / maxTokens) * 100).toFixed(0);
    return `${p.dim}⬆ ${promptTokens}  ⬇ ${completionTokens}  ctx: ${ctxK}k/${maxK}k (${pct}%)${p.reset}`;
  });

  define("tui:render-content-gap", (fromKind: string, toKind: string): string | null =>
    fromKind !== toKind ? "\n" : null);

  define("tui:render-tool-complete", (exitCode: number | null, elapsed: string, summary: string | undefined): string => {
    const timer = elapsed ? ` ${p.dim}${elapsed}${p.reset}` : "";
    const summaryStr = summary ? ` ${p.dim}${summary}${p.reset}` : "";
    if (exitCode === null) return `${p.muted}(timed out)${p.reset}`;
    if (exitCode === 0) return `${p.success}✓${p.reset}${summaryStr}${timer}`;
    return `${p.error}✗ exit ${exitCode}${p.reset}${summaryStr}${timer}`;
  });

  define("tui:render-command-output", (line: string, _kind: string | undefined): string =>
    `${p.dim}  ${line}${p.reset}`);

  define("tui:render-spinner", (label: string, frame: string, elapsed: string, hint: string | undefined): string => {
    const timer = elapsed ? ` ${p.dim}${elapsed}${p.reset}` : "";
    const hintStr = hint ? ` ${p.dim}${hint}${p.reset}` : "";
    return `${turnColour()}${frame} ${label}...${p.reset}${timer}${hintStr}`;
  });

  /** `icon`: the sign of the input mode the query came from, styled as the
   *  prompt shows it, and `color` that mode's colour, which the frame and
   *  the query take on; `❯` and the palette's accent when no input mode is
   *  behind the query (a remote session, a script). `footerRight` is drawn
   *  dim in the bottom border: the time a focus turn took. */
  define("tui:render-user-query", (query: string, width: number, modelLabel: string | undefined, icon?: string, color?: string, footerRight?: string): string[] => {
    const c = color ?? p.accent;
    const contentW = width - 4;
    let lines: string[] = [];
    for (const raw of query.split("\n")) {
      for (const wrapped of wrapLine(`${c}${raw}${p.reset}`, contentW)) {
        lines.push(wrapped);
      }
    }
    const MAX_QUERY_LINES = 20;
    if (lines.length > MAX_QUERY_LINES) {
      const overflow = lines.length - MAX_QUERY_LINES;
      lines = [...lines.slice(0, MAX_QUERY_LINES), `${p.dim}… ${overflow} more lines${p.reset}`];
    }
    return renderBoxFrame(lines, {
      width,
      style: "rounded",
      borderColor: c,
      title: icon ?? `${c}${p.bold}❯${p.reset}`,
      titleRight: modelLabel,
      bottomRight: footerRight ? `${p.dim}${footerRight}${p.reset}` : undefined,
    });
  });

  let backendInfo: { name: string; model?: string; provider?: string; label?: string; contextWindow?: number } | null = null;
  bus.on("agent:info", (info) => { backendInfo = info; });

  // ── Register fenced block transform (code blocks → ContentBlock) ──
  // Nobody is special — tui-renderer uses the same primitive as any extension.
  const fencedTransform = createFencedBlockTransform(bus, {
    open: /^```(\w*)\s*$/,
    close: /^```\s*$/,
    transform(match, content) {
      return { type: "code-block", language: match[1] || "", code: content };
    },
  });

  // ── Event subscriptions ─────────────────────────────────────

  /** The turn's query, and a message steered into the running turn (which
   *  comes through here too): the box, the response, the footer. */
  function onAgentQuery(e: BusEvents["agent:query"]): void {
    if (announcedMode !== undefined) {
      turnMode = announcedMode;
      announcedMode = undefined;
    }
    if (!shouldRender()) return;
    if (s.turnStart) drawHeldAnswer();
    else s.turnStart = now();
    s.turnQuery = e.query;
    s.spinnerStartTime = 0;
    s.swallowedSuggestCalls.clear();
    s.suggestedCommands.clear();
    s.argsDrawn.clear();
    // A message steered into the running turn: focus shows the newest one in
    // the footer's box, and the turn is drawn when it ends.
    if (s.focusTurn) {
      recordFocusEvent("agent:query", e);
      s.focusQueries.push(e.query);
      redrawSpinnerLine();
      return;
    }
    // Focus with a footer to show the question in: nothing of the turn
    // reaches the output while it runs. Without one there is nowhere to wait,
    // so it draws like clean does. The flag is set before the footer's first
    // frame, so it opens on the box, not on a spinner line. Switching into or
    // out of focus mid-turn is setOutputMode's work, not decided here.
    if (outputMode === "focus" && !s.docked) {
      s.focusTurn = true;
      if (openDock()) {
        s.focusQueries.push(e.query);
        recordFocusEvent("agent:query", e);
        startThinkingSpinner();
        redrawSpinnerLine();
        return;
      }
      s.focusTurn = false;
    }
    showUserQuery(e.query);
    startAgentResponse();
    openDock();
    startThinkingSpinner();
  }
  bus.on("agent:query", onAgentQuery);

  function onThinkingChunk(e: BusEvents["agent:thinking-chunk"]): void {
    if (!shouldRender()) return;
    // A focus turn shows nothing of its work: the answer comes in one piece.
    if (s.focusTurn) {
      recordFocusEvent("agent:thinking-chunk", e);
      return;
    }
    // clean draws no thinking at all: neither the text nor the spinner's
    // "thought" line (the spinner started with the query keeps running).
    if (hidesThinking()) return;
    s.thinkingPending = true;
    if (!s.isThinking) {
      s.isThinking = true;
      if (!s.showThinkingText) startThinkingSpinner();
    }
    if (s.showThinkingText) {
      stopCurrentSpinner();
      if (!s.renderer) startAgentResponse();
      if (e.text) {
        s.thinkingPending = false;
        breakAfterHiddenStep();
        // Wrap each sub-line so dim survives \n boundaries in the renderer.
        const wrapped = `${p.dim}${e.text.replace(/\n/g, `${p.reset}\n${p.dim}`)}${p.reset}`;
        s.renderer!.push(wrapped);
        drain();
      }
    }
  }
  bus.on("agent:thinking-chunk", onThinkingChunk);

  function onResponseChunk(e: BusEvents["agent:response-chunk"]): void {
    if (!shouldRender()) return;
    const { blocks } = e;
    // A focus turn keeps its answer for the end: the text and the code, and
    // nothing about the steps in between.
    if (s.focusTurn) {
      recordFocusEvent("agent:response-chunk", e);
      for (const block of blocks) {
        if (block.type === "text") s.focusAnswer.push({ type: "text", text: block.text });
        else if (block.type === "code-block") s.focusAnswer.push({ type: "code-block", language: block.language, code: block.code });
      }
      return;
    }
    // Inject spacing: append \n to text blocks that precede non-text blocks
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      const next = blocks[i + 1];
      if (block.type === "text" && next && next.type !== "text") {
        block.text += "\n";
      }
    }
    for (const block of blocks) {
      switch (block.type) {
        case "text":
          if (block.text) writeAgentText(block.text);
          break;
        case "code-block":
          writeCodeBlock(block.language, block.code);
          break;
        case "image":
          writeInlineImage(block.data);
          break;
        case "raw":
          flushForRaw();
          out().write(block.escape);
          break;
      }
    }
  }
  bus.on("agent:response-chunk", onResponseChunk);

  let pendingUsage: { prompt_tokens: number; completion_tokens: number } | null = null;
  function onUsage(e: BusEvents["agent:usage"]): void {
    if (s.focusTurn) {
      recordFocusEvent("agent:usage", e);
      return;
    }
    pendingUsage = e;
  }
  bus.on("agent:usage", onUsage);

  function onResponseDone(e: BusEvents["agent:response-done"]): void {
    if (!shouldRender()) return;
    // A focus turn's usage is not drawn: the turn ends as clean, without one.
    if (s.focusTurn) {
      recordFocusEvent("agent:response-done", e);
      pendingUsage = null;
      return;
    }
    s.isThinking = false;
    // The usage line ends with the time the turn took (`· 12s`); a backend
    // that reports no usage (the bridges) gets the time on a line of its own.
    const took = s.turnStart ? formatElapsed(now() - s.turnStart) : "";
    if ((pendingUsage || took) && s.renderer && !hidesWork()) {
      // Flush any buffered partial line first — otherwise responses that
      // don't end with a newline emit the usage line before their final text.
      s.renderer.flush();
      const parts: string[] = [];
      if (pendingUsage) {
        const { prompt_tokens, completion_tokens } = pendingUsage;
        const maxTokens = backendInfo?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
        parts.push(ctx.call("tui:render-usage", prompt_tokens, completion_tokens, maxTokens));
      }
      if (took) parts.push(`${p.dim}${took}${p.reset}`);
      s.renderer.writeLine("");
      s.renderer.writeLine(parts.join(`${p.dim} · ${p.reset}`));
      drain();
    }
    pendingUsage = null;
    endAgentResponse();
  }
  bus.on("agent:response-done", onResponseDone);

  // ── Tool batch grouping ──────────────────────────────────────────
  const GROUPABLE_KINDS = new Set(["read", "search"]);
  const GROUP_MAX_VISIBLE = 5;
  const KIND_ICONS: Record<string, string> = { read: "◆", search: "⌕" };

  // Read-only batch tools run in parallel, so their events arrive interleaved
  // and append-only output can't un-interleave them. Buffer each group instead
  // of streaming; mutating/streaming tools are sequential and still render live.
  interface GroupMember { detail: string; ok: boolean; summary?: string; done: boolean; }
  interface GroupState {
    total: number;
    completed: number;
    finalized: boolean;
    order: string[];                 // callIds, in start order
    members: Map<string, GroupMember>;
  }
  let batchGroups = new Map<string, GroupState>();
  let batchSize = 0;

  /** A lone tool has nothing to interleave with, so deferral applies only to
   *  read-only kinds in a multi-tool batch. */
  function isDeferred(kind: string): boolean {
    return batchSize > 1 && GROUPABLE_KINDS.has(kind) && batchGroups.has(kind);
  }

  function onToolBatch(e: BusEvents["agent:tool-batch"]): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {                    // a focus turn draws no batch groups
      recordFocusEvent("agent:tool-batch", e);
      return;
    }
    if (hidesWork()) return;                  // no batch groups are drawn in clean
    if (!replaying) fencedTransform.flush();
    finalizeAllGroups();
    closeToolLine();
    batchGroups = new Map();
    batchSize = 0;
    for (const group of e.groups) {
      batchSize += group.tools.length;
      batchGroups.set(group.kind, { total: group.tools.length, completed: 0, finalized: false, order: [], members: new Map() });
    }
  }
  bus.on("agent:tool-batch", onToolBatch);

  function onToolStarted(e: BusEvents["agent:tool-started"]): void {
    if (!shouldRender()) return;
    // A focus turn keeps only what it staged at the prompt: the steps in
    // between stay out of the output, and text before a tool call was the
    // agent narrating those steps, not the answer.
    if (s.focusTurn) {
      recordFocusEvent("agent:tool-started", e);
      const name = e.name ?? e.title;
      if (name === "suggest_command" || name.endsWith("__suggest_command")) {
        const command = stagedCommand(e.rawInput);
        if (command && !s.focusStaged.includes(command)) s.focusStaged.push(command);
      } else {
        s.focusAnswer = [];
      }
      return;
    }
    if (!replaying) fencedTransform.flush();
    s.currentToolKind = e.kind;
    s.toolStartTime = now();

    // A staged command is not a tool run: it is one line saying the command
    // awaits you at the shell prompt, and the call draws nothing else — no ✓,
    // no ⎿, as if the agent had typed it for you.
    const toolName = e.name ?? e.title;
    if (toolName === "suggest_command" || toolName.endsWith("__suggest_command")) {
      if (e.toolCallId) s.swallowedSuggestCalls.add(e.toolCallId);
      const command = stagedCommand(e.rawInput);
      if (!command || s.suggestedCommands.has(command)) return;
      s.suggestedCommands.add(command);
      stopCurrentSpinner();
      finalizeAllGroups();
      closeToolLine();
      if (!s.renderer) startAgentResponse();
      contentGap("tool");
      s.renderer!.flush();
      s.renderer!.writeLine(stagedCommandLine(command));
      drain();
      s.paragraph = "drawn";
      startThinkingSpinner();
      return;
    }

    // clean and think draw no tool lines: the spinner runs while the tool
    // does, and what is drawn next starts a new paragraph.
    if (hidesWork()) {
      if (s.paragraph === "drawn") s.paragraph = "break";
      if (!s.spinner) startThinkingSpinner();
      return;
    }

    if (e.title === "user_shell") {
      stopCurrentSpinner();
      finalizeAllGroups();
      closeToolLine();
      if (!s.renderer) startAgentResponse();
      contentGap("tool");
      s.renderer!.flush();
      const cmd = (e.rawInput as any)?.command || "";
      s.renderer!.writeLine(`${p.dim}▶ user_shell: ${cmd}${p.reset}`);
      drain();
      s.hadToolCalls = true;
      return;
    }

    const kind = e.kind ?? "execute";
    if (isDeferred(kind)) {
      const group = batchGroups.get(kind)!;
      const id = e.toolCallId ?? `${kind}-${group.order.length}`;
      group.order.push(id);
      group.members.set(id, { detail: e.displayDetail ?? extractDetail(e), ok: true, done: false });
      s.hadToolCalls = true;
      if (!s.spinner) startThinkingSpinner();   // nothing's drawn yet — stand in until the block renders
      return;
    }

    // Eager: a single-tool turn, or a sequential mutating/streaming tool.
    stopCurrentSpinner();
    showToolCall(e.title, "", { ...e });
  }
  bus.on("agent:tool-started", onToolStarted);

  function onToolCompleted(e: BusEvents["agent:tool-completed"]): void {
    if (!shouldRender()) return;
    // A focus turn draws none of it: only the answer, at the end.
    if (s.focusTurn) {
      recordFocusEvent("agent:tool-completed", e);
      return;
    }
    s.toolExitCode = e.exitCode;
    // A staged command completed: nothing ran, and its line already showed it.
    if (e.toolCallId && s.swallowedSuggestCalls.delete(e.toolCallId)) {
      s.currentToolKind = undefined;
      s.spinnerStartTime = 0;
      startThinkingSpinner();
      return;
    }
    // clean draws no ✓, no output and no result body; the spinner goes on.
    if (hidesWork()) {
      s.currentToolKind = undefined;
      if (!s.spinner) startThinkingSpinner();
      return;
    }
    const resultDisplay = e.resultDisplay;
    const kind = e.kind ?? "execute";
    const group = batchGroups.get(kind);

    if (isDeferred(kind) && group) {
      const id = e.toolCallId ?? group.order[group.completed];
      const member = id ? group.members.get(id) : undefined;
      if (member) {
        member.done = true;
        member.ok = e.exitCode === 0;
        member.summary = resultDisplay?.summary;
      }
      group.completed++;
      s.currentToolKind = undefined;
      flushReadyGroups();
      if (!s.spinner) startThinkingSpinner();   // keep the spinner up for in-flight siblings
    } else {
      const pending = e.toolCallId ? s.pendingToolCompletes.get(e.toolCallId) : undefined;
      if (pending) s.pendingToolCompletes.delete(e.toolCallId!);
      // full drew the arguments under the call line: the ✓ needs no label
      // repeating them.
      const label = e.toolCallId && s.argsDrawn.delete(e.toolCallId)
        ? undefined
        : pending?.displayDetail ?? pending?.title;
      showToolComplete(e.exitCode, resultDisplay, label);
      s.currentToolKind = undefined;
      s.spinnerStartTime = 0;
      startThinkingSpinner();
    }
  }
  bus.on("agent:tool-completed", onToolCompleted);

  function onToolBatchComplete(e: BusEvents["agent:tool-batch-complete"]): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {
      recordFocusEvent("agent:tool-batch-complete", e);
      return;
    }
    // Backstop for a group whose members didn't all complete (e.g. errored).
    finalizeAllGroups();
  }
  bus.on("agent:tool-batch-complete", onToolBatchComplete);

  function onToolOutputChunk(e: BusEvents["agent:tool-output-chunk"]): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {
      recordFocusEvent("agent:tool-output-chunk", e);
      return;
    }
    if (hidesWork()) return;
    if (e.toolCallId && s.swallowedSuggestCalls.has(e.toolCallId)) return;
    writeCommandOutput(e.chunk);
  }
  bus.on("agent:tool-output-chunk", onToolOutputChunk);

  function onToolOutput(e: BusEvents["agent:tool-output"]): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {
      recordFocusEvent("agent:tool-output", e);
      return;
    }
    if (hidesWork()) return;
    flushCommandOutput();
  }
  bus.on("agent:tool-output", onToolOutput);

  function onCancelled(e: BusEvents["agent:cancelled"]): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {
      recordFocusEvent("agent:cancelled", e);
      s.focusCancelled = true;
      return;
    }
    s.isThinking = false;
    stopCurrentSpinner();
    showInfo("(cancelled)");
    endAgentResponse();
  }
  bus.on("agent:cancelled", onCancelled);

  bus.on("agent:processing-done", () => {
    if (!shouldRender()) return;
    // A focus turn is drawn here, in one piece, before anything else: the
    // footer goes first, then the turn as clean would have drawn it live.
    if (s.focusTurn) drawFocusTurn();
    s.isThinking = false;
    s.steerDraft = "";
    s.steers = 0;
    s.queued = 0;
    stopCurrentSpinner();
    endAgentResponse();
  });
  // The footer goes the moment the answer is finished, drawn or not: the
  // shell's own handler draws the mode's prompt next, and it would land under
  // it. Before the turn's mode is forgotten, so the order stays as it was.
  // The focus state ends here whatever `tui:should-render-agent` says: a turn
  // hidden from the output still ends, or the next query would be swallowed.
  bus.on("agent:processing-done", () => { closeDock(); resetFocus(); s.turnStart = 0; s.turnQuery = ""; });
  // Forgotten only now, after the rule under the answer was drawn in its colour.
  bus.on("agent:processing-done", () => { turnMode = undefined; announcedMode = undefined; });

  function onError(e: BusEvents["agent:error"]): void {
    if (!shouldRender()) return;
    // A focus turn says what went wrong when it ends, under the answer.
    if (s.focusTurn) {
      recordFocusEvent("agent:error", e);
      s.focusErrors.push(e.message);
      return;
    }
    writeErrorLine(e.message);
  }
  bus.on("agent:error", onError);

  bus.on("input:keypress", (e) => {
    if (e.key === "\x14") toggleThinkingDisplay(); // Ctrl+T
  });

  // ── Steering: typing while the turn runs ──────────────────────
  // What you type waits in the spinner's line; Enter hands it to the agent.
  bus.on("input:steer-draft", (e) => {
    s.steerDraft = e.text;
    s.queued = e.queued;
    redrawSpinnerLine();     // the next frame is 80 ms away: typing shows now
  });
  bus.on("agent:steer-queued", () => {
    s.steers += 1;
    redrawSpinnerLine();
  });
  bus.on("agent:steer-consumed", () => {
    s.steers = Math.max(0, s.steers - 1);
    redrawSpinnerLine();
  });
  bus.on("agent:steer-dropped", ({ texts, reason }) => {
    if (!shouldRender()) return;
    // One steer called back leaves the others waiting; the turn's end drops
    // them all.
    s.steers = reason === "cancelled" ? Math.max(0, s.steers - texts.length) : 0;
    // The turn was cancelled with messages still waiting: say they were never
    // sent, or they would vanish without a word.
    if (reason === "aborted" && texts.length > 0) {
      stopCurrentSpinner();
      for (const text of texts) showInfo(`not sent (cancelled): ${text}`);
    }
    redrawSpinnerLine();
  });
  // Interactive tool UI — stop spinner while tool has control
  bus.on("tool:interactive-start", () => { stopCurrentSpinner(); });

  bus.on("ui:info", (e) => {
    stopCurrentSpinner();
    showInfo(e.message);
    bus.emit("input:redraw", {});
    if (s.renderer) startThinkingSpinner();
  });
  bus.on("ui:error", (e) => {
    showError(e.message);
    bus.emit("input:redraw", {});
  });
  bus.on("ui:suggestion", (e) => {
    compositor.surface("status").writeLine(`${p.dim}💡 ${e.text}${p.reset}`);
  });

  /** The name a quest is shown with: "main", or its first prompt shortened. */
  function questName(id: string): string {
    if (id === "main") return "main";
    const { quests } = bus.emitPipe("agent:get-quests", { quests: [] });
    const quest = Array.isArray(quests) ? quests.find((q) => q.id === id) : undefined;
    const first = quest?.prompts[0];
    return first ? shortPromptText(first.text) : id;
  }

  /** A summary ash wrote on a switch back to an ancestor quest: printed in
   *  full under a dim heading naming the quest that keeps it, so you read
   *  what that conversation will get in front of its next prompt. */
  bus.on("agent:quest-summary", (e) => {
    if (!shouldRender()) return;
    stopCurrentSpinner();
    const renderer = new MarkdownRenderer(cappedW(), contentCap());
    renderer.writeLine(`${p.dim}summary for ${questName(e.targetId)}${p.reset}`);
    renderer.push(e.text);
    renderer.flush();
    const lines = renderer.drainLines();
    if (lines.length === 0) return;
    // A leading newline, as an error line has: the block starts on a fresh
    // row even while a mode's prompt is open; input:redraw then draws the
    // prompt again below it.
    out().write(`\n${lines.join("\n")}\n\n`);
    bus.emit("input:redraw", {});
  });

  /** A conversation resumed from the saved list: where you stand — a dim
   *  heading with its first prompt and its counts, then the active quest's
   *  last prompt and its last answer as markdown, when it has them. The
   *  mode stays open; input:redraw draws its prompt again below the block. */
  bus.on("agent:conversation-resumed", (e) => {
    if (!shouldRender()) return;
    stopCurrentSpinner();
    const renderer = new MarkdownRenderer(cappedW(), contentCap());
    const prompts = `${e.prompts} ${e.prompts === 1 ? "prompt" : "prompts"}`;
    const sides = e.sidequests > 0 ? ` · ${e.sidequests} ${e.sidequests === 1 ? "sidequest" : "sidequests"}` : "";
    renderer.writeLine(`${p.dim}resumed: ${shortPromptText(e.firstPrompt)} · ${prompts}${sides}${p.reset}`);
    if (e.lastPrompt !== undefined) {
      renderer.writeLine(`${p.dim}❯ ${shortPromptText(e.lastPrompt)}${p.reset}`);
    }
    if (e.lastAnswer !== undefined) renderer.push(e.lastAnswer);
    renderer.flush();
    const lines = renderer.drainLines();
    if (lines.length === 0) return;
    // A leading newline, as the summary block has: the block starts on a
    // fresh row even while a mode's prompt is open; input:redraw then draws
    // the prompt again below it.
    out().write(`\n${lines.join("\n")}\n\n`);
    bus.emit("input:redraw", {});
  });

  // ── Rendering functions ─────────────────────────────────────

  function drain(): void {
    if (!s.renderer) return;
    for (const line of s.renderer.drainLines()) {
      out().write(line + "\n");
      // Track whether we just emitted a blank line (for contentGap dedup).
      // Lines from the renderer are indented ("  "), so a blank line is "  " or empty.
      lastEmittedLineBlank = line.trimEnd() === "" || line.trimEnd().replace(/\x1b\[[^m]*m/g, "").trim() === "";
    }
  }

  /** A steered message comes in the middle of the answer: what is still held
   *  back of it (a table, an open code block, a half line) belongs above the
   *  new box. Without this the new response throws a held table away. */
  function drawHeldAnswer(): void {
    if (!replaying) fencedTransform.flush();
    if (!s.renderer) return;
    stopCurrentSpinner();
    s.renderer.flush();
    drain();
  }

  function startAgentResponse(): void {
    s.renderer = new MarkdownRenderer(cappedW(), contentCap());
    s.hadToolCalls = false;
    s.paragraph = "fresh";
    const border: string | null = ctx.call("tui:response-border", "top", cappedW());
    if (border) s.renderer.writeLine(border);
    drain();
    ctx.call("tui:response-start");
  }

  /**
   * Insert an empty line when transitioning between different content kinds
   * (e.g., text → tool, tool → text, diff → tool) for visual breathing room.
   * Avoids double-blanks by checking if the last emitted line was already empty.
   */
  let lastEmittedLineBlank = false;

  /** True when it wrote a gap. */
  function contentGap(kind: "text" | "tool" | "diff" | "code" | "info"): boolean {
    let wrote = false;
    if (s.lastContentKind) {
      const gap: string | null = ctx.call("tui:render-content-gap", s.lastContentKind, kind);
      if (gap) {
        if (s.renderer) { s.renderer.flush(); drain(); }
        out().write(gap);
        wrote = true;
      }
    }
    s.lastContentKind = kind;
    return wrote;
  }

  /** In clean and think a hidden tool ran since text or thinking was last
   *  drawn: what comes next starts a new paragraph, or it would run on from
   *  the line before the tool ("…the config.The answer"). The renderer drops
   *  the blank line when the text before already ended with one. */
  function breakAfterHiddenStep(): void {
    if (s.paragraph === "break" && s.renderer) {
      s.renderer.flush();
      s.renderer.writeLine("");
      drain();
    }
    s.paragraph = "drawn";
  }

  function showCollapsedThinking(): void {
    if (hidesThinking()) return;   // clean draws no thinking at all
    if (s.thinkingPending && !s.showThinkingText) {
      // Just clear the pending flag — the spinner already indicates thinking.
      // No need for a separate "… thinking" label that clutters the output.
      s.thinkingPending = false;
    }
  }

  function endAgentResponse(): void {
    finalizeAllGroups();
    closeToolLine();
    stopCurrentSpinner();
    if (s.renderer) {
      ctx.call("tui:response-end", s.hadToolCalls);
      s.renderer.flush();
      const border: string | null = ctx.call("tui:response-border", "bottom", cappedW());
      if (border) s.renderer.writeLine(border);
      drain();
      out().write("\n");
      s.renderer = null;
    }
  }

  /** The backend and model the query box names on its right, styled for a
   *  box's title: `ash/swift`, whichever half is known. */
  function queryModelLabel(): string | undefined {
    const backend = backendInfo?.name;
    const model = modelDisplayName(backendInfo?.model, backendInfo?.provider, backend, getSettings().modelLabels, backendInfo?.label);
    if (backend && model) return `${p.dim}${backend}/${p.reset}${p.bold}${model}${p.reset}`;
    if (model) return `${p.bold}${model}${p.reset}`;
    if (backend) return `${p.bold}${backend}${p.reset}`;
    return undefined;
  }

  /** Draw the question's box; `footerRight` goes in its bottom border (the
   *  time a focus turn took). */
  function showUserQuery(query: string, footerRight?: string): void {
    const querySurface = compositor.surface("query");
    const framed: string[] = ctx.call("tui:render-user-query", query, querySurface.columns, queryModelLabel(), turnMode?.icon, turnMode?.color, footerRight);
    if (framed.length > 0) {
      querySurface.write("\n");
      for (const line of framed) {
        querySurface.writeLine(line);
      }
    }
  }

  function writeAgentText(text: string): void {
    finalizeAllGroups();
    closeToolLine();
    s.hadToolCalls = false;
    if (s.isThinking) {
      s.isThinking = false;
      if (s.showThinkingText) closeThinkingText();
    }
    showCollapsedThinking();
    stopCurrentSpinner();
    if (!s.renderer) startAgentResponse();
    if (contentGap("text")) s.paragraph = "drawn";
    breakAfterHiddenStep();
    s.renderer!.push(text);
    drain();
  }

  /** End the streamed thinking text under a thin rule: what comes next does
   *  not run on from its last line, and needs no paragraph break of its own. */
  function closeThinkingText(): void {
    if (!s.renderer) return;
    s.renderer.flush();
    const w = Math.min(80, out().columns);
    s.renderer.writeLine(`${p.dim}${"─".repeat(w)}${p.reset}`);
    drain();
    s.paragraph = "drawn";
  }

  define("render:code-block", (language: string, code: string, width: number) => {
    flushForRaw();
    contentGap("code");
    for (const line of codeBlockLines(language, code, Math.min(contentCap(), width - 2))) {
      s.renderer!.writeLine(line);
    }
    drain();
  });

  function writeCodeBlock(language: string, code: string): void {
    ctx.call("render:code-block", language, code, cappedW());
  }

  function flushForRaw(): void {
    closeToolLine();
    stopCurrentSpinner();
    if (!s.renderer) startAgentResponse();
    s.renderer!.flush();
    drain();
  }

  define("render:image", (data: Buffer) => {
    flushForRaw();
    const escape = encodeImageForTerminal(data);
    if (escape) {
      out().write("  " + escape + "\n");
    }
  });

  function writeInlineImage(data: Buffer): void {
    ctx.call("render:image", data);
  }

  /**
   * Default renderer for tool result bodies. Extensions can advise this handler
   * to override rendering for specific body kinds or add new ones:
   *
   *   ctx.advise("render:result-body", (next, body, width) => {
   *     if (body.kind === "diff") return myCustomDiffRenderer(body, width);
   *     return next(body, width);
   *   });
   */
  define("render:result-body", (body: ToolResultBody, width: number): string[] => {
    if (body.kind === "diff") {
      return renderDiffBody(body.diff as DiffResult, body.filePath, width);
    }
    if (body.kind === "lines") {
      return renderLinesBody(body.lines, width, body.maxLines);
    }
    return [];
  });

  /**
   * Default renderer for standalone diffs (e.g. permission prompts).
   * Extensions can advise this to customize diff rendering:
   *
   *   ctx.advise("tui:render-diff", (next, filePath, diff, width) => {
   *     return myCustomDiffBox(filePath, diff, width);
   *   });
   */
  define("tui:render-diff", (filePath: string, diff: DiffResult, width: number): string[] => {
    return renderDiffBody(diff, filePath, width);
  });

  /** Display a diff inline above the agent response (e.g. for pre-execute
   *  preview from a gating advisor). Formats via `tui:render-diff` so
   *  advisors can theme it. */
  define("tui:show-diff", (filePath: string, diff: DiffResult): void => showDiff(filePath, diff));

  function showDiff(filePath: string, diff: DiffResult): void {
    if (!shouldRender()) return;
    if (s.focusTurn) {              // no diffs in a focus turn
      recordFocusEvent("tui:show-diff", { filePath, diff });
      return;
    }
    if (hidesWork()) return;                  // no diffs in clean
    stopCurrentSpinner();
    showCollapsedThinking();
    const lines = ctx.call("tui:render-diff", filePath, diff, cappedW()) as string[];
    if (lines.length === 0) return;
    if (!s.renderer) startAgentResponse();
    contentGap("diff");
    for (const line of lines) s.renderer!.writeLine(line);
    drain();
    s.lastContentKind = "tool";
  }

  /** Render a diff as framed box lines (pure — no TUI state side effects). */
  function renderDiffBody(diff: DiffResult, filePath: string, width: number): string[] {
    if (diff.isIdentical) return [];
    const boxW = Math.min(120, width - 2);
    const contentW = boxW - 4;

    const maxLines = showAll()
      ? Infinity
      : diff.isNewFile
        ? getSettings().newFilePreviewLines
        : getSettings().diffMaxLines;
    const diffLines = renderDiff(diff, {
      width: contentW,
      filePath,
      maxLines,
      trueColor: true,
      gutterLine: false,
    });
    const rendered = diffLines.length > 1 ? ["", ...diffLines.slice(1), ""] : diffLines;
    // full: every line, and a line too long for the box wraps inside it.
    const body = showAll() ? rendered.flatMap((line) => wrapLine(line, contentW)) : rendered;

    return renderBoxFrame(body, {
      width: boxW,
      style: "rounded",
      borderColor: p.dim,
      title: diffTitle(filePath, diff),
    });
  }

  /** Render output lines, cut to the line cap and the width — or, in full,
   *  all of them, wrapped. */
  function renderLinesBody(lines: string[], width: number, maxLines?: number): string[] {
    const all = showAll();
    const max = all ? lines.length : maxLines ?? 10;
    const shown = lines.slice(0, max);
    const contentW = Math.max(1, width - 6);
    const output: string[] = [];
    for (const line of shown) {
      if (all) {
        for (const piece of wrapLine(line, contentW)) output.push(`  ${p.dim}  ${piece}${p.reset}`);
        continue;
      }
      const text = line.length > contentW ? line.slice(0, contentW - 1) + "…" : line;
      output.push(`  ${p.dim}  ${text}${p.reset}`);
    }
    if (!all && lines.length > max) {
      output.push(`  ${p.dim}  … ${lines.length - max} more lines${p.reset}`);
    }
    return output;
  }

  /** The command a `suggest_command` call stages at the prompt: one line, no
   *  padding, or "" when it has nothing to stage. */
  function stagedCommand(rawInput: unknown): string {
    const raw = (rawInput as { command?: unknown } | undefined)?.command;
    return typeof raw === "string" ? raw.trim().replace(/\n/g, " ") : "";
  }

  /** The label a staged command's line carries: "at your prompt:" when the
   *  command waits at the shell, "suggests:" when it is only drawn (the
   *  compare view's second agent, whose command is not staged). */
  define("tui:staged-command-label", (): string => "at your prompt:");

  /** A staged command's line: as if the agent had typed it at your prompt. */
  function stagedCommandLine(command: string): string {
    const label = ctx.call("tui:staged-command-label") as string | undefined ?? "at your prompt:";
    return `  ${p.muted}→${p.reset} ${p.dim}${label}${p.reset} ${command}`;
  }

  /** Extract a detail string from tool args for group continuation display. */
  function extractDetail(extra: { rawInput?: unknown; locations?: { path: string; line?: number | null }[] }): string {
    if (extra.locations && extra.locations.length > 0) {
      const loc = extra.locations[0]!;
      const fp = shortPath(loc.path);
      return loc.line ? `${fp}:${loc.line}` : fp;
    }
    const raw = extra.rawInput as Record<string, unknown> | undefined;
    if (!raw) return "";
    if (typeof raw.command === "string") return `$ ${raw.command}`;
    if (typeof raw.source === "string") {
      const firstLine = raw.source.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
      return firstLine.length > 80 ? firstLine.slice(0, 77) + "…" : firstLine;
    }
    if (typeof raw.pattern === "string") return raw.pattern;
    if (typeof raw.path === "string") return shortPath(raw.path);
    if (typeof raw.query === "string") return `"${raw.query}"`;
    return "";
  }

  function showToolCall(
    title: string,
    command?: string,
    extra?: {
      toolCallId?: string;
      kind?: string;
      icon?: string;
      locations?: { path: string; line?: number | null }[];
      rawInput?: unknown;
      displayDetail?: string;
      batchIndex?: number;
      batchTotal?: number;
    },
  ): void {
    closeToolLine();
    stopCurrentSpinner();
    if (!s.renderer) startAgentResponse();
    showCollapsedThinking();
    contentGap("tool");
    s.renderer!.flush();
    drain();
    const lines = renderToolCall({
      title,
      command: command || undefined,
      kind: extra?.kind,
      icon: extra?.icon,
      locations: extra?.locations,
      rawInput: extra?.rawInput,
      displayDetail: extra?.displayDetail,
    }, cappedW(), shellCwd, { color: turnMode?.color });

    for (let i = 0; i < lines.length - 1; i++) {
      s.renderer!.writeLine(lines[i]!);
    }
    drain();
    if (lines.length > 0) {
      out().write(`  ${stripTerminalControls(lines[lines.length - 1]!)}`);
      if (extra?.toolCallId) {
        s.openTool = {
          callId: extra.toolCallId,
          title,
          kind: extra.kind,
          displayDetail: extra.displayDetail ?? extractDetail(extra),
        };
      }
    }
    // full: the exact arguments under the call line — every one of them,
    // wrapped, nothing cut. The line ends first, so the ✓ lands under them.
    if (showAll() && extra?.rawInput !== undefined) {
      const args = renderToolArgs(extra.rawInput, cappedW());
      if (args.length > 0) {
        if (extra.toolCallId) s.argsDrawn.add(extra.toolCallId);
        if (s.openTool) closeToolLine();
        else out().write("\n");
        for (const line of args) s.renderer!.writeLine(line);
        drain();
      }
    }
    s.hadToolCalls = true;
    s.commandOutputLineCount = 0;
    s.commandOutputOverflow = 0;
  }

  function showToolComplete(
    exitCode: number | null,
    resultDisplay?: ToolResultDisplay,
    labelTitle?: string,
  ): void {
    if (!s.renderer) return;
    stopCurrentSpinner();
    const elapsed = s.toolStartTime ? formatElapsed(now() - s.toolStartTime) : "";
    const mark: string = ctx.call("tui:render-tool-complete", exitCode, elapsed, resultDisplay?.summary);

    if (!labelTitle && s.openTool && s.commandOutputLineCount === 0) {
      out().write(` ${stripTerminalControls(mark)}\n`);
      s.openTool = null;
    } else {
      closeToolLine();
      flushCommandOutput();
      s.renderer.writeLine(labelTitle
        ? `  ${p.muted}⎿${p.reset} ${p.dim}${labelTitle}${p.reset} ${mark}`
        : `  ${mark}`);
      drain();
    }

    if (resultDisplay?.body) renderResultBody(resultDisplay.body);
  }

  function renderResultBody(body: ToolResultBody): void {
    if (!s.renderer) return;
    const lines: string[] = ctx.call("render:result-body", body, cappedW()) ?? [];
    for (const line of lines) {
      s.renderer!.writeLine(line);
    }
    if (lines.length > 0) drain();
  }

  // Thinking is always assumed available — the TUI renders thinking
  // tokens whenever they arrive, regardless of backend.
  function hasThinkingMode(): boolean {
    return true;
  }

  /**
   * The spinner's hint: whatever else it was given, then your steer draft in
   * the turn's colour and how many messages wait for the agent. `used` is
   * the width the frame, the label and the timer already take, so the draft
   * can be cut from the left: the line never wraps, you see its end.
   */
  function spinnerHint(used: number): string | undefined {
    const head = s.spinnerOpts.hint ?? "";
    const waiting = s.steers + s.queued;
    const tail = waiting > 0 ? `${waiting} queued` : "";
    if (!s.steerDraft) return [head, tail].filter(Boolean).join(" · ") || undefined;
    const parts = (head ? 1 : 0) + 1 + (tail ? 1 : 0);
    // "❯ " and the separators take their share; what is left is the draft.
    // One column is kept free, so the line never lands on the last one.
    const room = out().columns - used - 2 - 3 * (parts - 1) - head.length - tail.length - 2;
    let draft = s.steerDraft;
    const chars = [...draft];
    if (chars.length > room) draft = room > 1 ? `…${chars.slice(-(room - 1)).join("")}` : chars.slice(-1).join("");
    const marked = `${p.reset}${turnColour()}❯ ${draft}${p.reset}${p.dim}`;
    return [head, marked, tail].filter(Boolean).join(" · ");
  }

  /** Draw the spinner line in place: the frame, the label, the timer, the hint. */
  function drawSpinnerLine(frame: string, elapsed: string): void {
    const used = 2 + 1 + 1 + s.spinnerLabel.length + 3 + (elapsed ? 1 + elapsed.length : 0);
    const line: string = ctx.call("tui:render-spinner", s.spinnerLabel, frame, elapsed, spinnerHint(used));
    out().write(`\r  ${line}\x1b[K`);
  }

  /** Redraw the spinner line as it stands, without advancing the frame: what
   *  you type shows at once instead of at the next 80 ms tick. Docked, that
   *  means the footer, which holds both the spinner and the prompt line. */
  function redrawSpinnerLine(): void {
    if (s.docked) {
      s.dock?.update();
      return;
    }
    if (!s.spinner) return;
    const frame = SPINNER_FRAMES[s.spinner.frame % SPINNER_FRAMES.length]!;
    drawSpinnerLine(frame, formatElapsed(now() - s.spinner.startTime));
  }

  function startThinkingSpinner(): void {
    if (!s.spinnerStartTime) s.spinnerStartTime = now();
    stopCurrentSpinner();
    const thinking = hasThinkingMode();
    s.spinnerLabel = thinking ? "Thinking" : "Working";
    s.spinnerOpts = { startTime: s.spinnerStartTime };
    s.spinner = createSpinner({ startTime: s.spinnerStartTime });
    // Docked, the footer's status line is the spinner: drawing an inline one
    // too would push the answer up and down every 80 ms.
    if (s.docked) return;
    s.spinnerInterval = setInterval(() => {
      if (s.spinner) {
        const frame = SPINNER_FRAMES[s.spinner.frame % SPINNER_FRAMES.length]!;
        s.spinner.frame++;
        drawSpinnerLine(frame, formatElapsed(now() - s.spinner.startTime));
      }
    }, 80);
  }

  function stopCurrentSpinner(): void {
    if (s.spinnerInterval) {
      clearInterval(s.spinnerInterval);
      s.spinnerInterval = null;
    }
    if (s.spinner) {
      // Docked, the spinner is the footer's status line: there is no line in
      // the output to rub out.
      if (!s.docked) out().write("\r\x1b[2K");
      s.spinner = null;
    }
  }

  // ── The footer (turn dock) ──────────────────────────────────────
  // From an input mode, the spinner and the prompt line you type in are
  // pinned under the turn's output, which scrolls above them.

  /** The dock the shell offers for the turn; null headless, in the renderer's
   *  own tests, and once an overlay or a remote session redirected the stream.
   *  Asked once, when the turn's footer opens: the turn keeps that dock. */
  function turnDock(): TurnDock | null {
    return (ctx.call("turn-dock") as TurnDock | null | undefined) ?? null;
  }

  /** Pin the footer for this turn — from an input mode only (a script or a
   *  remote session has no prompt line to show). True when it is pinned: the
   *  dock offers itself only while the agent stream still lands on its
   *  screen, so an overlay or a remote session gets no footer. */
  function openDock(): boolean {
    if (s.docked) return false;
    if (turnMode === undefined) return false;
    const dock = turnDock();
    if (!dock) return false;

    s.docked = true;
    s.dock = dock;
    s.dockStart = now();
    s.dockFrame = 0;
    dock.open(renderFooter);
    s.dockInterval = setInterval(() => {
      s.dockFrame++;
      dock.update();
    }, 80);
    // A timer never keeps the process (or a test) alive on its own.
    s.dockInterval.unref?.();
    return true;
  }

  /** What the footer shows: in focus, the question's box and under it the
   *  prompt line; otherwise the spinner as a status line and the prompt. */
  function renderFooter(columns: number): DockFrame {
    const prompt = ctx.call("input:turn-prompt", columns) as { line: string; cursor: number } | null | undefined;
    if (s.focusTurn) {
      const rows = focusBoxRows(columns - 1);
      if (!prompt) return { lines: rows };
      return { lines: [...rows, prompt.line], cursor: { row: rows.length, col: prompt.cursor } };
    }

    const waiting = s.steers + s.queued;
    const status: string = ctx.call(
      "tui:render-spinner",
      "Thinking",
      SPINNER_FRAMES[s.dockFrame % SPINNER_FRAMES.length]!,
      formatElapsed(now() - s.dockStart),
      waiting > 0 ? `${waiting} queued` : undefined,
    );
    const line = `  ${status}`;
    if (!prompt) return { lines: [line] };
    return { lines: [line, prompt.line], cursor: { row: 1, col: prompt.cursor } };
  }

  /** The focus footer's box: the newest question in the turn's colour, wrapped
   *  as its static box wraps it, at most three rows (the first two, then how
   *  many are held back). */
  function focusBoxRows(width: number): string[] {
    const c = turnColour();
    const query = s.focusQueries[s.focusQueries.length - 1] ?? "";
    let lines: string[] = [];
    for (const raw of query.split("\n")) {
      for (const wrapped of wrapLine(`${c}${raw}${p.reset}`, width - 4)) lines.push(wrapped);
    }
    if (lines.length > 3) {
      lines = [...lines.slice(0, 2), `${p.dim}… ${lines.length - 2} more lines${p.reset}`];
    }
    const waiting = s.steers + s.queued;
    const footerRight = [formatElapsed(now() - s.dockStart), waiting > 0 ? `${waiting} queued` : ""]
      .filter(Boolean)
      .join(" · ");
    return renderFocusBox({
      content: lines,
      width,
      color: c,
      title: turnMode?.icon ?? `${c}${p.bold}❯${p.reset}`,
      titleRight: queryModelLabel(),
      footerRight: footerRight || undefined,
      frame: s.dockFrame,
      animation: focusAnimation,
    });
  }

  /** Forget the focus turn: it is over, drawn or not. The turn must always end
   *  its focus state, or the next query would be taken for a steered message
   *  and the whole turn swallowed. */
  function resetFocus(): void {
    s.focusTurn = false;
    s.focusQueries = [];
    s.focusQueriesDrawn = 0;
    s.focusAnswer = [];
    s.focusStaged = [];
    s.focusErrors = [];
    s.focusCancelled = false;
    s.focusRecording = [];
  }

  /** Hold an event a focus stretch draws nowhere, with the time it came:
   *  leaving focus mid-turn replays it (see leaveFocusStretch). Recorded
   *  next to the focus state the turn keeps for its end — a turn that never
   *  leaves focus is drawn from that state, as today, and the recording is
   *  dropped with it. */
  function recordFocusEvent(name: string, payload: unknown): void {
    s.focusRecording.push({ name, payload, time: Date.now() });
  }

  /** Switch into focus while a turn runs: what is drawn so far ends cleanly
   *  where it is — no half line, no open tool line, no spinner line left
   *  behind — and from then on nothing of the turn is drawn; the footer shows
   *  the question's box. Only with a footer: without one focus keeps drawing
   *  like clean, as today. */
  function enterFocusStretch(): void {
    if (!s.docked || s.focusTurn) return;
    finalizeAllGroups();
    closeToolLine();
    stopCurrentSpinner();
    if (s.renderer) {
      s.renderer.flush();
      drain();
    }
    s.focusTurn = true;
    // The questions asked so far were drawn above; the footer's box shows the
    // newest, and only questions steered in from now on are drawn at the end.
    s.focusQueries = s.turnQuery ? [s.turnQuery] : [];
    s.focusQueriesDrawn = s.focusQueries.length;
    s.focusAnswer = [];
    s.focusStaged = [];
    s.focusErrors = [];
    s.focusCancelled = false;
    s.focusRecording = [];
    redrawSpinnerLine();     // docked: the footer redraws as the box at once
  }

  /** Switch out of focus while a turn runs: the footer goes back to the
   *  spinner, and everything the turn did while in focus is drawn now, in
   *  order, as the new mode would have drawn it live. The focus state was
   *  collected for a turn that ends in focus; this one draws live from now
   *  on, so it goes — nothing is drawn twice. */
  function leaveFocusStretch(): void {
    if (!s.focusTurn) return;
    s.focusTurn = false;
    const recording = s.focusRecording;
    s.focusRecording = [];
    s.focusQueries = [];
    s.focusQueriesDrawn = 0;
    s.focusAnswer = [];
    s.focusStaged = [];
    s.focusErrors = [];
    s.focusCancelled = false;
    replayFocusEvents(recording);
    redrawSpinnerLine();     // docked: the footer redraws as the spinner at once
  }

  /** Run a focus stretch's recorded events through the drawing code, each at
   *  the time it really came. The handlers are called directly — nothing is
   *  re-emitted on the bus, and the fenced transform is not flushed: it holds
   *  the live stream's pending text. */
  function replayFocusEvents(recording: FocusRecordedEvent[]): void {
    const savedNow = nowOverride;
    replaying = true;
    try {
      for (const event of recording) {
        nowOverride = event.time;
        switch (event.name) {
          case "agent:query": onAgentQuery(event.payload as BusEvents["agent:query"]); break;
          case "agent:thinking-chunk": onThinkingChunk(event.payload as BusEvents["agent:thinking-chunk"]); break;
          case "agent:response-chunk": onResponseChunk(event.payload as BusEvents["agent:response-chunk"]); break;
          case "agent:usage": onUsage(event.payload as BusEvents["agent:usage"]); break;
          case "agent:response-done": onResponseDone(event.payload as BusEvents["agent:response-done"]); break;
          case "agent:tool-batch": onToolBatch(event.payload as BusEvents["agent:tool-batch"]); break;
          case "agent:tool-started": onToolStarted(event.payload as BusEvents["agent:tool-started"]); break;
          case "agent:tool-completed": onToolCompleted(event.payload as BusEvents["agent:tool-completed"]); break;
          case "agent:tool-batch-complete": onToolBatchComplete(event.payload as BusEvents["agent:tool-batch-complete"]); break;
          case "agent:tool-output-chunk": onToolOutputChunk(event.payload as BusEvents["agent:tool-output-chunk"]); break;
          case "agent:tool-output": onToolOutput(event.payload as BusEvents["agent:tool-output"]); break;
          case "agent:error": onError(event.payload as BusEvents["agent:error"]); break;
          case "agent:cancelled": onCancelled(event.payload as BusEvents["agent:cancelled"]); break;
          case "tui:show-diff": {
            const { filePath, diff } = event.payload as { filePath: string; diff: DiffResult };
            showDiff(filePath, diff);
            break;
          }
        }
      }
    } finally {
      nowOverride = savedNow;
      replaying = false;
    }
  }

  /** Draw a focus turn that has ended: the questions it asked that were not
   *  drawn above already (a turn that began outside focus drew them live),
   *  then the answer in one piece, as a clean turn would have drawn it live.
   *  The footer goes first, so what is drawn lands at the end of the output.
   *  The last drawn question's box keeps the time the turn took in its bottom
   *  border, where the live box counted it. */
  function drawFocusTurn(): void {
    const took = formatElapsed(now() - s.dockStart);
    const queries = s.focusQueries.slice(s.focusQueriesDrawn);
    const answer = s.focusAnswer;
    const staged = s.focusStaged;
    const errors = s.focusErrors;
    const cancelled = s.focusCancelled;
    closeDock();
    resetFocus();

    s.isThinking = false;
    queries.forEach((query, i) => showUserQuery(query, i === queries.length - 1 && took ? took : undefined));
    startAgentResponse();
    for (const block of answer) {
      if (block.type === "text") {
        if (block.text) writeAgentText(block.text);
      } else if (block.type === "code-block") {
        writeCodeBlock(block.language, block.code);
      }
    }
    for (const command of staged) {
      if (!s.renderer) startAgentResponse();
      contentGap("tool");
      s.renderer!.flush();
      s.renderer!.writeLine(stagedCommandLine(command));
      drain();
    }
    for (const message of errors) writeErrorLine(message);
    if (cancelled) showInfo("(cancelled)");
    endAgentResponse();
  }

  /** Take the footer away: the cursor goes back to the end of the output, and
   *  the shell draws the mode's prompt there. */
  function closeDock(): void {
    if (!s.docked) return;
    if (s.dockInterval) {
      clearInterval(s.dockInterval);
      s.dockInterval = null;
    }
    s.docked = false;
    s.dock?.close();
    s.dock = null;
  }

  function closeToolLine(): void {
    if (s.openTool) {
      out().write("\n");
      // Stash identity so the completion renders as ⎿ labeled, not inline ✓.
      s.pendingToolCompletes.set(s.openTool.callId, {
        title: s.openTool.title,
        kind: s.openTool.kind,
        displayDetail: s.openTool.displayDetail,
      });
      s.openTool = null;
    }
  }

  /** Render a deferred group as one contiguous block, skipping a group with no
   *  completed members (e.g. all errored before their events fired). */
  function finalizeGroup(kind: string): void {
    const group = batchGroups.get(kind);
    if (!group || group.finalized) return;
    group.finalized = true;
    const members = group.order
      .map((id) => group.members.get(id))
      .filter((m): m is GroupMember => !!m && m.done);
    if (members.length === 0) return;

    stopCurrentSpinner();
    closeToolLine();
    if (!s.renderer) startAgentResponse();
    showCollapsedThinking();
    contentGap("tool");
    s.renderer!.flush();
    drain();

    const icon = KIND_ICONS[kind] ?? "▶";
    // The grouped lines belong to the turn, so they wear its colour too.
    const colour = turnMode?.color ?? p.warning;
    const mark = (m: GroupMember): string => ctx.call("tui:render-tool-complete", m.ok ? 0 : 1, "", m.summary);

    if (members.length === 1) {
      const m = members[0]!;
      s.renderer!.writeLine(`${colour}${icon}${p.reset} ${kind} ${p.dim}${m.detail}${p.reset} ${mark(m)}`);
    } else {
      s.renderer!.writeLine(`${colour}${icon}${p.reset} ${kind}`);
      const visible = showAll() ? members.length : Math.min(members.length, GROUP_MAX_VISIBLE);
      const allShown = members.length <= visible;
      for (let i = 0; i < visible; i++) {
        const m = members[i]!;
        const connector = allShown && i === visible - 1 ? "└" : "├";
        s.renderer!.writeLine(`  ${p.muted}${connector}${p.reset} ${p.dim}${m.detail}${p.reset} ${mark(m)}`);
      }
      if (!allShown) {
        s.renderer!.writeLine(`  ${p.muted}└${p.reset} ${p.dim}+${members.length - visible} more${p.reset}`);
      }
    }
    drain();
  }

  function finalizeAllGroups(): void {
    for (const kind of batchGroups.keys()) finalizeGroup(kind);
  }

  /** Finalize ready groups in batch order, stopping at the first still in
   *  flight — so blocks render in dispatch order, not completion order. */
  function flushReadyGroups(): void {
    for (const [kind, group] of batchGroups) {
      if (group.finalized) continue;
      // Eager (non-groupable) groups never increment `completed`, so one earlier
      // in batch order is a barrier here: a deferred group after it renders at
      // the tool-batch-complete backstop, not incrementally. Order is preserved.
      if (group.completed < group.total) break;
      finalizeGroup(kind);
    }
  }

  function renderCommandLine(line: string): string {
    return ctx.call("tui:render-command-output", line, s.currentToolKind) as string;
  }

  /** Draw one line of a command's output. full wraps what does not fit the
   *  width instead of letting the line run off it; nothing else changes. */
  function writeCommandLine(line: string): void {
    if (!s.renderer) return;
    line = settledOutputLine(line);
    const pieces = showAll() ? wrapLine(line, Math.max(1, cappedW() - 2)) : [line];
    for (const piece of pieces) s.renderer.writeLine(renderCommandLine(piece));
  }

  /** How many lines of a command's output are drawn: every one of them in
   *  full, the setting's cap otherwise. */
  function commandOutputMaxLines(): number {
    if (showAll()) return Infinity;
    return s.currentToolKind === "read"
      ? getSettings().readOutputMaxLines
      : getSettings().maxCommandOutputLines;
  }

  function writeCommandOutput(chunk: string): void {
    if (!s.renderer) return;
    closeToolLine();
    const maxLines = commandOutputMaxLines();
    s.commandOutputBuffer += chunk;
    const lines = s.commandOutputBuffer.split(/\r?\n/);
    s.commandOutputBuffer = lines.pop()!;
    for (const line of lines) {
      if (s.commandOutputLineCount < maxLines) {
        writeCommandLine(line);
        s.commandOutputLineCount++;
      } else {
        s.commandOutputOverflow++;
        s.commandOverflowLines.push(line);
      }
    }
    drain();
  }

  /** Max overflow lines to show when a command fails. */
  const FAIL_OVERFLOW_MAX = 20;

  function flushCommandOutput(): void {
    if (!s.renderer) return;
    const maxLines = commandOutputMaxLines();
    if (s.commandOutputBuffer) {
      if (s.commandOutputLineCount < maxLines) {
        writeCommandLine(s.commandOutputBuffer);
        s.commandOutputLineCount++;
      } else {
        s.commandOutputOverflow++;
        s.commandOverflowLines.push(s.commandOutputBuffer);
      }
      s.commandOutputBuffer = "";
    }

    // On failure, show the tail of the overflow so the user can see the error
    const failed = s.toolExitCode !== null && s.toolExitCode !== 0;
    if (failed && s.commandOverflowLines.length > 0) {
      const tail = s.commandOverflowLines.slice(-FAIL_OVERFLOW_MAX);
      const skipped = s.commandOverflowLines.length - tail.length;
      if (skipped > 0) {
        writeCommandLine(`… ${skipped} lines hidden`);
      }
      for (const line of tail) {
        writeCommandLine(line);
      }
    } else if (s.commandOutputOverflow > 0 && maxLines > 0) {
      // Show last line of output so the user sees the tail (often the most useful part)
      const tail = s.commandOverflowLines[s.commandOverflowLines.length - 1];
      const hidden = tail ? s.commandOutputOverflow - 1 : s.commandOutputOverflow;
      if (hidden > 0) {
        writeCommandLine(`… ${hidden} more lines`);
      }
      if (tail) {
        writeCommandLine(tail);
      }
    }

    s.commandOutputOverflow = 0;
    s.commandOverflowLines = [];
    s.toolExitCode = null;
    drain();
  }

  function diffTitle(filePath: string, diff: DiffResult): string {
    const stats = diff.isNewFile
      ? `${p.success}+${diff.added}${p.reset}`
      : `${p.success}+${diff.added}${p.reset} ${p.error}-${diff.removed}${p.reset}`;
    return `${p.dim}${shortPath(filePath)}${p.reset}  ${stats}`;
  }

  function toggleThinkingDisplay(): void {
    s.showThinkingText = !s.showThinkingText;

    if (s.spinner) {
      stopCurrentSpinner();
      if (s.showThinkingText) {
        if (!s.renderer) startAgentResponse();
      } else {
        startThinkingSpinner();
      }
      return;
    }

    if (!s.isThinking) return;

    if (s.showThinkingText) {
      stopCurrentSpinner();
      if (!s.renderer) startAgentResponse();
      s.renderer!.writeLine(`${p.dim}Thinking (ctrl+t to collapse)${p.reset}`);
      drain();
    } else {
      closeThinkingText();
      startThinkingSpinner();
    }
  }

  function showError(message: string): void {
    const s = compositor.surface("status");
    s.write("\n" + stripTerminalControls(ctx.call("tui:render-error", message)) + "\n");
  }

  /** An error as the turn says one: inside the answer, above a blank line. */
  function writeErrorLine(message: string): void {
    stopCurrentSpinner();
    showCollapsedThinking();
    if (!s.renderer) startAgentResponse();
    contentGap("info");
    s.renderer!.writeLine(`${p.error}Error: ${message}${p.reset}`);
    s.renderer!.writeLine("");
    drain();
  }

  function showInfo(message: string): void {
    compositor.surface("status").writeLine(ctx.call("tui:render-info", message));
  }
}
