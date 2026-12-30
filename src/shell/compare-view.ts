/**
 * Compare view — the `>>` prompt: one question, two agents, two answers.
 *
 * compare:turn arrives right before the question's agent:submit (which
 * carries `compare`). The view takes the turn over from there:
 *
 * - The question's box is drawn once into the normal output, by the normal
 *   renderer, with both models' names in it (tui:render-user-query is
 *   advised for the turn).
 * - The main bus's agent stream is redirected into a column surface, so
 *   the first agent's normal drawing lands in the left column instead of
 *   the output — nothing is drawn twice. The status stream is redirected
 *   into a buffer; ui:info/ui:error lines during the turn are shown after
 *   the answers, not over the columns.
 * - agent:compare-started hands over the second agent's own bus. A second
 *   tui-renderer is attached to a throwaway wrapper bus that relays the
 *   second bus's events, drawing into the right column surface. The
 *   wrapper bus is dropped at the end of the turn, so no listener is left
 *   on the second agent's bus — the same bus is reused every turn.
 * - The turn dock pins a footer under the output: two columns side by side
 *   (one above the other under 80 columns), each with a heading row — its
 *   number, the model's name, a spinner and the elapsed time, then a ✓
 *   (or ✗ after an error or cancel) — and under it the last lines of the
 *   answer as the normal renderer draws them at the column's width. The
 *   last footer row is the prompt line (input:turn-prompt), cursor in it.
 * - The turn ends when both agents are done: agent:processing-done for the
 *   first (its shell:on-processing-done is advised to wait for the second)
 *   and agent:compare-done for the second, in either order. A first agent
 *   that is refused (ui:error, no processing events at all) ends the turn
 *   on agent:compare-done alone. The footer goes away without a trace and
 *   both answers are written into the normal output at the full width,
 *   re-laid-out from the recorded content blocks — not copied out of the
 *   column — each under a heading line with its number, model name, time
 *   and, when known, its tokens. Only then does the shell's
 *   on-processing-done run, exactly once, and the prompt comes back.
 *
 * Without a dock (headless, an overlay) there are no live columns, but the
 * answers are still recorded and written at the end.
 */
import "../agent/events.js"; // agent:compare-started, agent:compare-done
import "./events.js"; // compare:turn
import type { ExtensionContext } from "./host-types.js";
import type { BusEvents, ContentBlock } from "../core/event-bus.js";
import { EventBus } from "../core/event-bus.js";
import type { RenderSurface } from "../utils/compositor.js";
import { palette as p } from "../utils/palette.js";
import { padEndToWidth, stripTerminalControls, truncateAnsiToWidth } from "../utils/ansi.js";
import { MarkdownRenderer, contentWidthCap } from "../utils/markdown.js";
import { codeBlockLines } from "../utils/code-block.js";
import { SPINNER_FRAMES, formatElapsed } from "../utils/tool-display.js";
import { getSettings } from "../core/settings.js";
import type { DockFrame, TurnDock } from "./turn-dock.js";
import { attachRenderer } from "./renderer-attachment.js";

/** Below this many columns two columns are too narrow: the parts stack. */
const SIDE_BY_SIDE_MIN_COLS = 80;

/** A RenderSurface that keeps what the renderer draws as lines, the way a
 *  terminal would: `\n` completes a line, `\r` replaces the line being
 *  written (the spinner redraws itself that way), erase-to-end-of-line
 *  codes are dropped. `columns` reports the column's width, so the renderer
 *  lays the answer out at that width. */
interface ColumnSurface extends RenderSurface {
  /** The lines drawn so far, oldest first; the last may be partial. */
  getLines(): string[];
  detach(): void;
}

function createColumnSurface(getWidth: () => number): ColumnSurface {
  const lines: string[] = [];
  let current = "";
  let live = true;
  const write = (text: string): void => {
    if (!live) return;
    for (const part of text.split(/(\r?\n|\r)/)) {
      if (part === "\r") current = "";
      else if (part.endsWith("\n")) { lines.push(current); current = ""; }
      else current += part.replace(/\x1b\[\d*K/g, "");
    }
  };
  return {
    write,
    writeLine: (line) => write(line + "\n"),
    get columns(): number { return getWidth(); },
    get rows(): number { return 1000; },
    onResize(): () => void { return () => {}; },
    getLines(): string[] {
      return current ? [...lines, current] : [...lines];
    },
    detach(): void { live = false; },
  };
}

/** One agent's part of a compare turn: its column, its recorded answer. */
interface CompareSide {
  /** The model's name, as compare:turn gave it. */
  name: string;
  /** The column surface the agent's renderer draws into. */
  surface: ColumnSurface;
  /** The answer's content blocks, recorded from agent:response-chunk. */
  blocks: ContentBlock[];
  /** Commands the agent staged with suggest_command, in order. */
  stagedCommands: string[];
  /** Usage as agent:usage reported it; null when none came. */
  tokens: { prompt: number; completion: number } | null;
  /** When the answer started (0 until it did). */
  startTime: number;
  /** When it ended; null while it runs. */
  endTime: number | null;
  /** The error agent:error or agent:compare-done reported; null when none. */
  error: string | null;
  /** The answer was cancelled. */
  cancelled: boolean;
  /** The answer is over (processing-done / compare-done arrived). */
  done: boolean;
}

interface CompareTurn {
  first: CompareSide;
  second: CompareSide;
  /** The throwaway bus the second renderer is attached to; relays the
   *  second bus's events, dropped at the end of the turn. */
  secondWrapperBus: EventBus | null;
  /** The first agent started (processing-start or query seen). */
  firstStarted: boolean;
  /** The first agent was refused: ui:error with no processing events. */
  firstRefused: boolean;
  /** The dock this turn's footer is pinned with; null when there is none. */
  dock: TurnDock | null;
  /** Spins the footer's frames; null when no dock is open. */
  dockInterval: ReturnType<typeof setInterval> | null;
  /** Frames spun while the footer is open. */
  frame: number;
  /** ui:info/ui:error lines captured on the status stream during the turn. */
  statusLines: string[];
  /** The shell's on-processing-done still has to run once the turn ends. */
  shellDonePending: boolean;
  /** Everything to undo when the turn ends. */
  cleanups: Array<() => void>;
  /** Set once the turn has ended; guards against a double end. */
  ended: boolean;
}

export function activateCompareView(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const compositor = ctx.shell?.compositor;
  if (!compositor) return;

  let currentTurn: CompareTurn | null = null;

  /** The terminal's current width, from a stream that is not redirected. */
  const terminalCols = (): number => compositor.surface("query").columns;
  /** The terminal's current height, same source. */
  const terminalRows = (): number => compositor.surface("query").rows;

  /** The width of one column in the side-by-side footer. */
  const columnWidth = (): number => {
    const cols = terminalCols();
    if (cols >= SIDE_BY_SIDE_MIN_COLS) {
      return Math.max(10, Math.floor((cols - 2) / 2));
    }
    return Math.max(10, cols - 2);
  };

  const newSide = (name: string, getWidth: () => number): CompareSide => ({
    name,
    surface: createColumnSurface(getWidth),
    blocks: [],
    stagedCommands: [],
    tokens: null,
    startTime: 0,
    endTime: null,
    error: null,
    cancelled: false,
    done: false,
  });

  /** The command a suggest_command call staged, or "" when it has none. */
  const stagedCommandOf = (rawInput: unknown): string => {
    const raw = (rawInput as { command?: unknown } | undefined)?.command;
    return typeof raw === "string" ? raw.trim().replace(/\n/g, " ") : "";
  };

  /** Record one event of an agent's answer: the content blocks for the
   *  final full-width rendering, the usage for the heading, the error. */
  const recordSideEvent = (side: CompareSide, name: string, payload: unknown): void => {
    if (name === "agent:response-chunk") {
      const e = payload as BusEvents["agent:response-chunk"];
      for (const block of e.blocks) {
        if (block.type === "text" || block.type === "code-block") side.blocks.push(block);
      }
    } else if (name === "agent:tool-started") {
      const e = payload as BusEvents["agent:tool-started"];
      const toolName = e.name ?? e.title;
      if (toolName === "suggest_command" || toolName.endsWith("__suggest_command")) {
        const command = stagedCommandOf(e.rawInput);
        if (command && !side.stagedCommands.includes(command)) side.stagedCommands.push(command);
      }
    } else if (name === "agent:usage") {
      const e = payload as BusEvents["agent:usage"];
      side.tokens = { prompt: e.prompt_tokens, completion: e.completion_tokens };
    } else if (name === "agent:error") {
      side.error = (payload as BusEvents["agent:error"]).message;
    } else if (name === "agent:cancelled") {
      side.cancelled = true;
    }
  };

  // ── The footer ────────────────────────────────────────────────

  /** A side's heading row: its number, the model's name, a spinner while
   *  it works (a ✓ when done, ✗ after an error or cancel) and the elapsed
   *  time, which stands still once the answer is over. */
  const headingRow = (side: CompareSide, num: number, width: number, frame: number): string => {
    const now = Date.now();
    const end = side.endTime ?? now;
    const elapsed = side.startTime ? formatElapsed(end - side.startTime) : "";
    let mark: string;
    if (side.done || side.error || side.cancelled) {
      mark = side.error || side.cancelled ? `${p.error}✗${p.reset}` : `${p.success}✓${p.reset}`;
    } else {
      mark = `${p.accent}${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!}${p.reset}`;
    }
    const time = elapsed ? ` ${p.dim}${elapsed}${p.reset}` : "";
    const text = ` ${num} ${p.bold}${side.name}${p.reset} ${mark}${time}`;
    return padEndToWidth(truncateAnsiToWidth(text, width), width);
  };

  /** The last `max` lines of a side's column, each cut and padded to the
   *  column's width. */
  const columnLines = (side: CompareSide, width: number, max: number): string[] => {
    const all = side.surface.getLines();
    const tail = all.slice(Math.max(0, all.length - max));
    return tail.map((line) => padEndToWidth(truncateAnsiToWidth(line, width), width));
  };

  /** The footer frame: two columns side by side, or stacked under 80
   *  columns, with the prompt line last. The dock caps the height at the
   *  screen minus one row; the content lines are sized to fit. */
  const renderFooter = (turn: CompareTurn, columns: number): DockFrame => {
    const prompt = ctx.call("input:turn-prompt", columns) as { line: string; cursor: number } | null | undefined;
    // Rows the footer may take: the screen minus one, minus the prompt row.
    const maxRows = Math.max(1, terminalRows() - 1);
    const bodyRows = Math.max(1, maxRows - (prompt ? 1 : 0));

    let lines: string[];
    if (columns >= SIDE_BY_SIDE_MIN_COLS) {
      // Side by side: left column, a thin dim divider, right column.
      const leftW = Math.floor((columns - 2) / 2);
      const rightW = columns - 2 - leftW;
      const divider = `${p.dim}│${p.reset}`;
      const contentRows = Math.max(1, bodyRows - 1);
      const left = [
        headingRow(turn.first, 1, leftW, turn.frame),
        ...columnLines(turn.first, leftW, contentRows),
      ];
      const right = [
        headingRow(turn.second, 2, rightW, turn.frame),
        ...columnLines(turn.second, rightW, contentRows),
      ];
      const rows = Math.max(left.length, right.length);
      lines = [];
      for (let i = 0; i < rows; i++) {
        const l = left[i] ?? " ".repeat(leftW);
        const r = right[i] ?? " ".repeat(rightW);
        lines.push(l + divider + r);
      }
    } else {
      // Stacked: each part gets half of the height.
      const w = columns - 1;
      const half = Math.max(1, Math.floor((bodyRows - 2) / 2));
      lines = [
        headingRow(turn.first, 1, w, turn.frame),
        ...columnLines(turn.first, w, half),
        headingRow(turn.second, 2, w, turn.frame),
        ...columnLines(turn.second, w, half),
      ];
    }

    if (!prompt) return { lines };
    return { lines: [...lines, prompt.line], cursor: { row: lines.length, col: prompt.cursor } };
  };

  // ── The final output ──────────────────────────────────────────

  /** Write one side's answer into the normal output at the full width,
   *  under a heading line with its number, model name, time and tokens.
   *  The text is laid out for the full width from the recorded content
   *  blocks — not copied out of the column. `stagedLabel` is the label a
   *  staged command's line carries: "at your prompt:" for the agent whose
   *  command waits at the shell, "suggests:" for the one whose does not. */
  const writeFinalSide = (side: CompareSide, num: number, stagedLabel: string): void => {
    const out = compositor.surface("agent");
    const width = out.columns;
    const cap = contentWidthCap(getSettings().contentWidth);

    const end = side.endTime ?? Date.now();
    const elapsed = side.startTime ? formatElapsed(end - side.startTime) : "";
    const mark = side.error || side.cancelled ? `${p.error}✗${p.reset}` : `${p.success}✓${p.reset}`;
    const tokenStr = side.tokens
      ? ` · ${p.dim}⬆ ${side.tokens.prompt} ⬇ ${side.tokens.completion}${p.reset}`
      : "";
    const timeStr = elapsed ? ` ${p.dim}${elapsed}${p.reset}` : "";
    out.write("\n");
    out.writeLine(`${p.dim}${num}${p.reset} ${p.bold}${side.name}${p.reset} ${mark}${timeStr}${tokenStr}`);

    const inner = Math.max(10, Math.min(cap + 2, width) - 3);
    const renderer = new MarkdownRenderer(inner, cap);
    for (const block of side.blocks) {
      if (block.type === "text") {
        if (block.text) renderer.push(block.text);
      } else if (block.type === "code-block") {
        renderer.flush();
        renderer.writeLine("");
        for (const line of codeBlockLines(block.language, block.code, Math.min(cap, inner - 2))) renderer.writeLine(line);
        renderer.writeLine("");
      }
    }
    for (const command of side.stagedCommands) {
      renderer.flush();
      renderer.writeLine(`  ${p.muted}→${p.reset} ${p.dim}${stagedLabel}${p.reset} ${command}`);
    }
    renderer.flush();
    for (const line of renderer.drainLines()) {
      out.write(line + "\n");
    }
    if (side.error) out.writeLine(`${p.error}Error: ${stripTerminalControls(side.error)}${p.reset}`);
    if (side.cancelled) out.writeLine(`${p.muted}(cancelled)${p.reset}`);
  };

  // ── Ending the turn ───────────────────────────────────────────

  /** End the compare turn: the footer goes away without a trace, both
   *  answers are written into the normal output at the full width, the
   *  captured status lines are shown, and everything is undone — no
   *  listeners, no timers, no redirects left behind. If the shell's
   *  on-processing-done was delayed, it runs now, exactly once. */
  const endTurn = (turn: CompareTurn): void => {
    if (turn.ended) return;
    turn.ended = true;
    if (currentTurn === turn) currentTurn = null;

    const shellPending = turn.shellDonePending;
    turn.shellDonePending = false;

    // The footer goes first, so what is written lands at the end of the
    // output, not under a footer that is still pinned.
    if (turn.dockInterval) {
      clearInterval(turn.dockInterval);
      turn.dockInterval = null;
    }
    turn.dock?.close();
    turn.dock = null;

    // Undo the redirects and advisors before writing, so the answers land
    // in the normal output at the full width.
    for (const fn of turn.cleanups.splice(0)) {
      try { fn(); } catch { /* best effort */ }
    }
    turn.first.surface.detach();
    turn.second.surface.detach();

    // Both answers, the first agent's then the second one's. The first
    // agent's staged command waits at the shell prompt; the second's is
    // only suggested.
    writeFinalSide(turn.first, 1, "at your prompt:");
    writeFinalSide(turn.second, 2, "suggests:");
    compositor.surface("agent").write("\n");

    // ui:info/ui:error lines that arrived during the turn, after the answers.
    const statusOut = compositor.surface("status");
    for (const text of turn.statusLines) {
      statusOut.write(text);
    }

    // The shell's on-processing-done, delayed until both answers were in.
    // The advisor is gone now; this calls the shell's own handler.
    if (shellPending) ctx.call("shell:on-processing-done");
  };

  /** Whether the turn can end: the second agent is done, and the first is
   *  done or was refused (no processing events at all). */
  const turnCanEnd = (turn: CompareTurn): boolean =>
    turn.second.done && (turn.first.done || turn.firstRefused);

  /** End the turn when both sides are done. */
  const maybeEndTurn = (turn: CompareTurn): void => {
    if (!turnCanEnd(turn)) return;
    endTurn(turn);
  };

  // ── The turn starts ───────────────────────────────────────────

  bus.on("compare:turn", ({ first, second }) => {
    // A compare turn already running: end it before taking the next one.
    if (currentTurn) endTurn(currentTurn);

    const turn: CompareTurn = {
      first: newSide(first, columnWidth),
      second: newSide(second, columnWidth),
      secondWrapperBus: null,
      firstStarted: false,
      firstRefused: false,
      dock: null,
      dockInterval: null,
      frame: 0,
      statusLines: [],
      shellDonePending: false,
      cleanups: [],
      ended: false,
    };
    currentTurn = turn;

    // The dock, asked before the turn-dock advisor goes on: the normal
    // renderer must not open its own footer over this one.
    const dock = ctx.call("turn-dock") as TurnDock | null | undefined;
    turn.dock = dock ?? null;
    if (turn.dock) {
      const unadvise = ctx.advise("turn-dock", (next) =>
        currentTurn === turn ? null : next());
      turn.cleanups.push(unadvise);
    }

    // The question's box names both models.
    const unadviseQuery = ctx.advise(
      "tui:render-user-query",
      (next, q: string, width: number, modelLabel: string | undefined, icon?: string, color?: string, footerRight?: string) => {
        if (currentTurn !== turn) return next(q, width, modelLabel, icon, color, footerRight);
        const both = `${p.dim}${first}${p.reset}${p.dim} vs ${p.reset}${p.dim}${second}${p.reset}`;
        return next(q, width, both, icon, color, footerRight);
      },
    );
    turn.cleanups.push(unadviseQuery);

    // The first agent's normal drawing lands in the left column, not in
    // the output; the status stream is captured for after the answers.
    const restoreAgent = compositor.redirect("agent", turn.first.surface);
    turn.cleanups.push(restoreAgent);
    const statusSurface: RenderSurface = {
      write: (text) => { turn.statusLines.push(text); },
      writeLine: (line) => { turn.statusLines.push(line + "\n"); },
      get columns() { return terminalCols(); },
      get rows() { return terminalRows(); },
      onResize: (cb) => compositor.surface("query").onResize(cb),
    };
    const restoreStatus = compositor.redirect("status", statusSurface);
    turn.cleanups.push(restoreStatus);

    // Record the first agent's answer from the main bus. onAny runs before
    // the regular listeners, so the recording sees every event even when
    // the normal renderer is suppressed by an overlay.
    const unAny = bus.onAny((name, payload) => {
      if (currentTurn !== turn) return;
      if (name === "agent:processing-start" || name === "agent:query") {
        turn.firstStarted = true;
        if (!turn.first.startTime) turn.first.startTime = Date.now();
      } else if (name === "agent:processing-done") {
        turn.first.done = true;
        turn.first.endTime = Date.now();
      } else if (name === "ui:error" && !turn.firstStarted) {
        // No processing events at all: the first agent was refused.
        turn.firstRefused = true;
        turn.first.error = (payload as BusEvents["ui:error"]).message;
      } else {
        recordSideEvent(turn.first, name, payload);
      }
    });
    turn.cleanups.push(unAny);

    // The shell's on-processing-done waits for the second agent: the turn
    // counts as running until both answers are in.
    const unadviseDone = ctx.advise("shell:on-processing-done", (next) => {
      if (currentTurn !== turn) return next();
      turn.first.done = true;
      turn.first.endTime = Date.now();
      if (turn.second.done) {
        // Both are done: end the view (which runs any pending shell
        // on-processing-done), then let the shell finish the turn.
        endTurn(turn);
        return next();
      }
      turn.shellDonePending = true;
      return undefined;
    });
    turn.cleanups.push(unadviseDone);

    // The second agent is done: exactly once per compare submit, whatever
    // happened — also when it could not start, or the question was refused.
    const onCompareDone = ({ error }: BusEvents["agent:compare-done"]): void => {
      if (currentTurn !== turn) return;
      turn.second.done = true;
      turn.second.endTime = Date.now();
      if (error === "cancelled") turn.second.cancelled = true;
      else if (error) turn.second.error = error;
      maybeEndTurn(turn);
    };
    bus.on("agent:compare-done", onCompareDone);
    turn.cleanups.push(() => bus.off("agent:compare-done", onCompareDone));

    // The output mode in force now, also when changed during the turn: the
    // second renderer sits on its own bus, so the mode is relayed to it.
    const onMode = (e: BusEvents["output:mode"]): void => {
      if (currentTurn !== turn || !turn.secondWrapperBus) return;
      turn.secondWrapperBus.emit("output:mode", e);
    };
    bus.on("output:mode", onMode);
    turn.cleanups.push(() => bus.off("output:mode", onMode));

    // Pin the footer, when there is a dock to pin it with.
    if (turn.dock) {
      const dock = turn.dock;
      dock.open((columns) => renderFooter(turn, columns));
      turn.dockInterval = setInterval(() => {
        turn.frame++;
        dock.update();
      }, 80);
      turn.dockInterval.unref?.();
    }
  });

  // ── The second agent's bus ────────────────────────────────────

  bus.on("agent:compare-started", ({ bus: secondBus }) => {
    const turn = currentTurn;
    if (!turn) return;
    if (!turn.second.startTime) turn.second.startTime = Date.now();

    // The second renderer is attached to a throwaway wrapper bus that
    // relays the second bus's events. Dropping the wrapper at the end of
    // the turn drops every listener the renderer registered — the second
    // agent's own bus (usually the same one every turn) is left clean.
    const wrapper = new EventBus();
    turn.secondWrapperBus = wrapper;
    const unpipe = secondBus.onAny((name, payload, meta) => {
      if (currentTurn !== turn) return;
      // The answer's text goes through the wrapper's transforms, which
      // recognise code blocks, as the first agent's goes through the main bus's.
      if (name === "agent:response-chunk" || name === "agent:response-done") {
        wrapper.emitTransform(name, payload as never);
      } else {
        wrapper.relay(meta, payload);
      }
    });
    turn.cleanups.push(unpipe);
    // Stops the renderer's spinner when the turn ends before this answer did.
    turn.cleanups.push(() => wrapper.emit("agent:processing-done", {}));
    // Recorded after those transforms.
    wrapper.onAny((name, payload) => {
      if (name === "agent:processing-done") turn.second.endTime ??= Date.now();
      else recordSideEvent(turn.second, name, payload);
    });

    attachRenderer(wrapper, turn.second.surface, {
      instanceId: "compare-2",
      // The second agent's command is not staged at the shell prompt.
      stagedCommandLabel: "suggests:",
    });
  });
}
