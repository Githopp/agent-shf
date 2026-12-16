/**
 * The focus view's box: the question you asked, in the colour of the key you
 * asked with, inside a frame that keeps moving so a screen that is still
 * still says the agent is working.
 *
 * Pure — strings in, strings out. The caller redraws it every 80 ms with a
 * frame number that only grows. Twelve redraws a second is often enough that
 * the bytes matter, so border cells of the same brightness share one SGR run
 * and every row ends with a reset.
 */

import { padEndToWidth, truncateAnsiToWidth, visibleLen } from "../utils/ansi.js";

export type FocusAnimation = "light" | "pulse" | "off";

export interface FocusBoxOptions {
  /** The box's text rows (already styled; may contain ANSI SGR codes). Each is cut to the inner width. */
  content: string[];
  /** Total width in columns, borders included (minimum 10). */
  width: number;
  /** The key's SGR colour, e.g. "\x1b[36m" (basic ANSI colours: they follow the terminal's palette). */
  color: string;
  /** Left title in the top border (pre-styled, e.g. the bold coloured sign "❯"). */
  title?: string;
  /** Right title in the top border (pre-styled, e.g. the model "ash/swift"). */
  titleRight?: string;
  /** Right text in the bottom border, drawn dim (e.g. "12s · 1 queued"). */
  footerRight?: string;
  /** Animation step: +1 every 80 ms. */
  frame: number;
  animation: FocusAnimation;
}

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";

/** Narrower than this and the frame would leave no room for text. */
const MIN_WIDTH = 10;

/** One lap of the light, and one breath of the pulse, in frames of 80 ms. */
const LIGHT_LAP = 30;
const PULSE_CYCLE = 25;

/** The shortest lit trail the light leaves behind its head: a bare head reads
 *  as a dropped pixel rather than as movement. */
const LIGHT_TAIL_MIN = 4;

/** Border brightness: dim, then the plain colour, then bold. */
type Level = 0 | 1 | 2;

/** What each level adds on top of the key's colour; normal is the bare colour. */
const LEVEL_SGR = [DIM, "", BOLD] as const;

/**
 * One piece of a row: either a frame char drawn at a brightness, or a stretch
 * of text (a title, the footer) that keeps its own styling and is never lit.
 */
type Cell =
  | { frame: true; ch: string; level: Level }
  | { frame: false; text: string };

/** The box's rows, top border first; every row exactly `width` visible columns. */
export function renderFocusBox(opts: FocusBoxOptions): string[] {
  const width = Math.max(MIN_WIDTH, Math.floor(opts.width));
  const rows = opts.content;
  const rowCount = rows.length;
  // The perimeter is walked as one ring: both horizontal borders, plus one
  // cell per content row on each side.
  const perimeter = 2 * width + 2 * rowCount;

  const levelAt = (index: number): Level => {
    if (opts.animation === "off") return 1;
    if (opts.animation === "pulse") return pulseLevel(opts.frame);
    return lightLevel(index, opts.frame, perimeter);
  };

  // The top row is numbered left to right; the bottom one right to left, so
  // the ring goes clockwise — down the right side and back up the left.
  const topLevel = (col: number): Level => levelAt(col);
  const bottomLevel = (col: number): Level => levelAt(width + rowCount + (width - 1 - col));

  const out: string[] = [
    paint(topCells(width, fitTitles(width, opts.title, opts.titleRight), topLevel), opts.color),
  ];
  for (let r = 0; r < rowCount; r++) {
    const right = levelAt(width + r);
    const left = levelAt(2 * width + rowCount + (rowCount - 1 - r));
    out.push(paint(contentCells(rows[r]!, width - 4, left, right), opts.color));
  }
  out.push(paint(bottomCells(width, fitFooter(width, opts.footerRight), bottomLevel), opts.color));
  return out;
}

/**
 * How bright the light is at `index`: the head and the cell behind it are
 * bright, the trail fades to normal, the rest of the ring waits dim. It runs
 * clockwise, one lap every 30 frames.
 */
function lightLevel(index: number, frame: number, perimeter: number): Level {
  const head = Math.floor((frame * perimeter) / LIGHT_LAP) % perimeter;
  const tail = Math.max(LIGHT_TAIL_MIN, Math.round(perimeter / 12));
  const behind = (((head - index) % perimeter) + perimeter) % perimeter;
  if (behind <= 1) return 2;
  return behind < 2 + tail ? 1 : 0;
}

/** How bright the whole frame is: it breathes in and out over 2 s (25 frames),
 *  dim at the start of a breath, bright in the middle. */
function pulseLevel(frame: number): Level {
  const b = (1 - Math.cos((2 * Math.PI * frame) / PULSE_CYCLE)) / 2;
  if (b < 0.34) return 0;
  return b < 0.67 ? 1 : 2;
}

/**
 * Turn a row's cells into one string. The level is set just before a run of
 * cells that share it, and a reset goes in front of every run and in front of
 * text, so nothing a row starts can colour what follows it.
 */
function paint(cells: Cell[], color: string): string {
  let out = "";
  let i = 0;
  while (i < cells.length) {
    const cell = cells[i]!;
    if (!cell.frame) {
      out += RESET + cell.text;
      i++;
      continue;
    }
    const level = cell.level;
    let run = "";
    while (i < cells.length) {
      const next = cells[i]!;
      if (!next.frame || next.level !== level) break;
      run += next.ch;
      i++;
    }
    out += RESET + LEVEL_SGR[level] + color + run;
  }
  return out + RESET;
}

/**
 * The top border: the corner, at least one dash, the left title, the fill, the
 * right title, another dash, the corner. A title flush against a corner reads
 * as part of it, hence the dashes at both ends.
 */
function topCells(
  width: number,
  titles: { left: string; right: string },
  level: (col: number) => Level,
): Cell[] {
  const inner = width - 2;
  const leftBlock = titles.left ? visibleLen(titles.left) + 2 : 0;
  const rightBlock = titles.right ? visibleLen(titles.right) + 2 : 0;
  const dashes = Math.max(0, inner - leftBlock - rightBlock);

  // Where the dashes go: at both ends when anything is written, plus one
  // between the two titles. `fitTitles` leaves room for exactly these.
  let lead = 0;
  let mid = 0;
  let trail = 0;
  if (leftBlock > 0 && rightBlock > 0) {
    lead = Math.min(1, dashes);
    trail = Math.min(1, dashes - lead);
    mid = Math.max(0, dashes - lead - trail);
  } else if (leftBlock > 0) {
    lead = Math.min(1, dashes);
    mid = Math.max(0, dashes - lead);
  } else if (rightBlock > 0) {
    trail = Math.min(1, dashes);
    lead = Math.max(0, dashes - trail);
  } else {
    lead = dashes;
  }

  // The column, not the cell count: a title is one cell but several columns.
  const cells: Cell[] = [];
  let col = 0;
  const pushFrame = (ch: string): void => {
    cells.push({ frame: true, ch, level: level(col) });
    col++;
  };
  const pushDash = (n: number): void => {
    for (let k = 0; k < n; k++) pushFrame("─");
  };
  const pushText = (text: string): void => {
    cells.push({ frame: false, text });
    col += visibleLen(text);
  };

  pushFrame("╭");
  pushDash(lead);
  if (leftBlock > 0) pushText(` ${titles.left} `);
  pushDash(mid);
  if (rightBlock > 0) pushText(` ${titles.right} `);
  pushDash(trail);
  pushFrame("╮");
  return cells;
}

/** A content row: a border on each side, one space of padding, and the text
 *  cut and padded to what is left. The text ends with a reset so its colour
 *  stops dead at the border. */
function contentCells(text: string, innerWidth: number, left: Level, right: Level): Cell[] {
  const cut = visibleLen(text) > innerWidth ? truncateAnsiToWidth(text, innerWidth) : text;
  const body = padEndToWidth(cut, innerWidth) + RESET;
  return [
    { frame: true, ch: "│", level: left },
    { frame: false, text: ` ${body} ` },
    { frame: true, ch: "│", level: right },
  ];
}

/** The bottom border: dashes, the footer in dim, one dash, the corner. The
 *  footer text is not a border cell — the light passes behind it. */
function bottomCells(width: number, footer: string, level: (col: number) => Level): Cell[] {
  const inner = width - 2;
  const footerBlock = footer ? visibleLen(footer) + 2 : 0;
  const tail = footer ? 1 : 0;
  const dashes = Math.max(0, inner - footerBlock - tail);

  const cells: Cell[] = [];
  let col = 0;
  const pushFrame = (ch: string): void => {
    cells.push({ frame: true, ch, level: level(col) });
    col++;
  };
  const pushDash = (n: number): void => {
    for (let k = 0; k < n; k++) pushFrame("─");
  };

  pushFrame("╰");
  pushDash(dashes);
  if (footer) {
    cells.push({ frame: false, text: `${DIM} ${footer} ${RESET}` });
    col += footerBlock;
    pushDash(tail);
  }
  pushFrame("╯");
  return cells;
}

/**
 * Fit both titles into the top border. The right one gives way first: the left
 * is the sign you asked with, and the right is metadata you can lose a letter
 * of. What survives is cut with an ellipsis; what cannot keep a letter is
 * dropped, so at least one dash always sits before, between and after them.
 */
function fitTitles(width: number, title?: string, titleRight?: string): { left: string; right: string } {
  let left = title ?? "";
  let right = titleRight ?? "";
  const inner = width - 2;
  if (!left && !right) return { left, right };

  // Both shown: three dashes at least (one at each end, one between).
  if (left && right && visibleLen(left) + 2 + visibleLen(right) + 2 > inner - 3) {
    const budget = inner - 3 - (visibleLen(left) + 2) - 2;
    right = budget >= 1 ? truncateAnsiToWidth(right, budget) : "";
  }

  // One shown (or the right one just went): two dashes at least.
  const lastBudget = inner - 4;
  const last = right || left;
  if (last && visibleLen(last) > lastBudget) {
    const cut = lastBudget >= 1 ? truncateAnsiToWidth(last, lastBudget) : "";
    if (right) right = cut;
    else left = cut;
  }
  return { left, right };
}

/**
 * Fit the footer into the bottom border: one dash before it, one after. Cut
 * with an ellipsis when it is long, drop it when not even that fits.
 */
function fitFooter(width: number, footerRight?: string): string {
  if (!footerRight) return "";
  const budget = width - 6; // corners, the two dashes and the padding around the text
  if (visibleLen(footerRight) <= budget) return footerRight;
  return budget >= 1 ? truncateAnsiToWidth(footerRight, budget) : "";
}
