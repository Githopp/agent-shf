/**
 * TurnDock — a footer of a few rows pinned to the bottom of the screen while
 * a turn's output streams above it.
 *
 * No scroll region and no alternate screen: output keeps going to the normal
 * screen, so lines pushed off the top land in the terminal's own scrollback.
 * The footer is simply drawn after the output and erased before the next
 * write. DECSC (`ESC 7`) is what makes that possible: every frame ends with
 * the cursor down in the footer, every frame starts by restoring the place
 * where the output stopped.
 */

import type { RenderSurface } from "../utils/compositor.js";
import { stripAnsi, stripCursorControls, truncateAnsiToWidth } from "../utils/ansi.js";

/** What the footer shows: its rows, top to bottom, and where the caret is
 *  (row index into `lines`, 0-based visible column); no cursor = the
 *  terminal cursor stays hidden. */
export interface DockFrame { lines: string[]; cursor?: { row: number; col: number } }

// A frame is one synchronized update with the cursor hidden: the erase and the
// redraw reach the terminal together, so the footer never blinks or tears.
const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const SAVE_CURSOR = "\x1b7";
const RESTORE_CURSOR = "\x1b8";
const CLEAR_BELOW = "\x1b[J";
const CLEAR_ROW = "\r\x1b[2K";
const RESET = "\x1b[0m";

/**
 * Where the output cursor stands after `text`: still mid-row unless the write
 * ended on a line break. A write that is nothing but escape codes changes
 * nothing on screen, so it keeps the previous answer. `stripAnsi` drops
 * carriage returns along with the escapes, hence the "\r" test earning its
 * keep only for text handed to us raw.
 */
function afterWrite(atLineStart: boolean, text: string): boolean {
  const rest = stripAnsi(text);
  if (rest === "") return atLineStart;
  const last = rest[rest.length - 1];
  return last === "\n" || last === "\r";
}

export class TurnDock {
  private readonly base: RenderSurface;
  private render: ((columns: number) => DockFrame) | null = null;
  private opened = false;
  private suspended = false;
  /** Whether the output cursor sits at column 1 of an empty row — the one case
   *  where the footer needs one row less and starts on that very row. */
  private atLineStart = true;

  /** The surface output goes through. While the dock is closed (or suspended) it passes
   *  every write straight to `base`. While open, each write lands above the footer. */
  readonly surface: RenderSurface;

  constructor(base: RenderSurface) {
    this.base = base;
    this.surface = {
      write: (text) => { this.write(text); },
      writeLine: (line) => { this.write(line + "\n"); },
      get columns() { return base.columns; },
      get rows() { return base.rows; },
      onResize: (cb) => base.onResize(cb),
    };
    // A resize moves the footer's right edge, so redraw on the new width.
    this.base.onResize(() => {
      if (!this.opened || this.suspended) return;
      const placed = this.place();
      this.frame(this.erase() + placed.work, placed.cursor);
    });
  }

  /** Pin a footer; `render(columns)` is called on every draw to get the frame. */
  open(render: (columns: number) => DockFrame): void {
    this.render = render;
    this.opened = true;
    this.suspended = false;
    this.atLineStart = true;
    const placed = this.place();
    this.frame(placed.work, placed.cursor);
  }

  /** Draw the footer again (call after the frame's content changed). No-op when closed or suspended. */
  update(): void {
    if (!this.opened || this.suspended) return;
    const placed = this.place();
    this.frame(this.erase() + placed.work, placed.cursor);
  }

  /** Erase the footer for good: the cursor goes back to where the output ends, and is shown. Writes pass through again. */
  close(): void {
    if (!this.opened) return;
    if (this.suspended) {
      this.base.write(SHOW_CURSOR);
    } else {
      this.base.write(SYNC_START + this.erase() + SHOW_CURSOR + SYNC_END);
    }
    this.opened = false;
    this.suspended = false;
    this.render = null;
  }

  /** Someone else draws for a while (a shell command, a permission prompt): erase the footer, pass writes through. */
  suspend(): void {
    if (!this.opened || this.suspended) return;
    this.base.write(this.erase() + SHOW_CURSOR);
    this.suspended = true;
  }

  /** Take over again from where the cursor is now and draw the footer. */
  resume(): void {
    if (!this.opened || !this.suspended) return;
    this.suspended = false;
    // Whatever ran meanwhile decided where the cursor is; assume it is mid-row
    // so the footer starts on the next row instead of over the last one.
    this.atLineStart = false;
    const placed = this.place();
    this.frame(placed.work, placed.cursor);
  }

  /** True from open() until close(); a suspension is not a close. */
  get isOpen(): boolean {
    return this.opened;
  }

  /** Output write: erase the footer, let the text land where the output ends,
   *  draw the footer again below it. */
  private write(text: string): void {
    if (!this.opened || this.suspended) {
      this.base.write(text);
      return;
    }
    // Where the text leaves the cursor decides the footer's row, so settle it
    // before placing.
    this.atLineStart = afterWrite(this.atLineStart, text);
    const placed = this.place();
    this.frame(this.erase() + text + placed.work, placed.cursor);
  }

  /** One write per frame, bracketed by the sync markers; the cursor is shown
   *  only when the frame says where it goes. */
  private frame(work: string, cursor: boolean): void {
    this.base.write(SYNC_START + HIDE_CURSOR + work + (cursor ? SHOW_CURSOR : "") + SYNC_END);
  }

  /** Back to the output cursor and clear down: the footer rows go with it. */
  private erase(): string {
    return RESTORE_CURSOR + CLEAR_BELOW;
  }

  /** Draw the footer under the output cursor, leaving the cursor on the frame's
   *  caret (or on the last footer row) for the next erase to restore. */
  private place(): { work: string; cursor: boolean } {
    const columns = this.base.columns;
    const frame = this.render?.(columns) ?? { lines: [] };
    // A footer taller than the screen would leave no output at all; keep the
    // bottom rows and let the top ones go.
    const maxRows = Math.max(0, this.base.rows - 1);
    const lines = frame.lines.length > maxRows
      ? frame.lines.slice(frame.lines.length - maxRows)
      : frame.lines;
    const k = lines.length;
    // Nothing but the save: an empty footer still has to own the position the
    // erase will restore to.
    if (k === 0) return { work: SAVE_CURSOR, cursor: false };

    let work = "";
    // Room below the output cursor without moving it sideways: IND walks down
    // (scrolling the screen when it is at the bottom), CUU walks back up to the
    // row the output ends on.
    const n = this.atLineStart ? k - 1 : k;
    if (n > 0) work += "\x1bD".repeat(n) + `\x1b[${n}A`;
    work += SAVE_CURSOR;
    // A half-written line stays visible: the footer starts on the row below it.
    if (!this.atLineStart) work += "\x1b[1B";
    for (let i = 0; i < k; i++) {
      if (i > 0) work += "\x1b[1B";
      // One column stays free so a long footer line is cut, never wrapped: a
      // wrapped row would eat a row the footer counts on. A line can hold text
      // from outside (a command, an answer), so only its colours pass.
      work += CLEAR_ROW + truncateAnsiToWidth(stripCursorControls(lines[i]!), columns - 1) + RESET;
    }

    if (!frame.cursor) return { work, cursor: false };
    const row = Math.min(Math.max(frame.cursor.row, 0), k - 1);
    const up = k - 1 - row;
    if (up > 0) work += `\x1b[${up}A`;
    const col = Math.min(Math.max(frame.cursor.col, 0), Math.max(0, columns - 2));
    work += `\x1b[${col + 1}G`;
    return { work, cursor: true };
  }
}
