/**
 * Tests for src/shell/focus-box.ts.
 *
 * The box is redrawn twelve times a second, so what matters is exact columns
 * and exact brightness. These read the rows back as cells — the character plus
 * the SGR in effect for it — rather than matching escape sequences.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { stripAnsi, visibleLen } from "../../src/utils/ansi.js";
import { renderFocusBox, type FocusBoxOptions } from "../../src/shell/focus-box.js";

const CYAN = "\x1b[36m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";

/** Everything the animation may light up. */
const FRAME = new Set(["╭", "╮", "╰", "╯", "─", "│"]);

/** A row as cells: each visible character with the SGR codes in effect for it,
 *  i.e. whatever has been set since the last reset. */
function cells(row: string): { sgr: string; ch: string }[] {
  const out: { sgr: string; ch: string }[] = [];
  let sgr = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\x1b" && row[i + 1] === "[") {
      const end = row.indexOf("m", i);
      const code = row.slice(i, end + 1);
      sgr = code === RESET ? "" : sgr + code;
      i = end;
      continue;
    }
    out.push({ sgr, ch: row[i]! });
  }
  return out;
}

/** Every border cell of a box, in drawing order, with where it sits. */
function frameCells(rows: string[]): { row: number; col: number; sgr: string; ch: string }[] {
  return rows.flatMap((line, row) =>
    cells(line)
      .map((cell, col) => ({ row, col, ...cell }))
      .filter((cell) => FRAME.has(cell.ch)),
  );
}

/** A box with sensible defaults for whatever the test is not about. */
function box(over: Partial<FocusBoxOptions>): string[] {
  return renderFocusBox({ content: ["hi"], width: 20, color: CYAN, frame: 0, animation: "off", ...over });
}

test("every row is exactly the box width, whatever it holds", () => {
  for (const width of [10, 40, 120]) {
    for (const withText of [false, true]) {
      for (const rowCount of [1, 3]) {
        for (const long of [false, true]) {
          const content = Array.from({ length: rowCount }, (_, i) =>
            long ? `question ${i + 1} that runs well past the right edge of the box` : `q${i + 1}`);
          const rows = renderFocusBox({
            content,
            width,
            color: CYAN,
            frame: 7,
            animation: "light",
            ...(withText
              ? { title: `${CYAN}${BOLD}❯${RESET}`, titleRight: "ash/swift", footerRight: "12s · 1 queued" }
              : {}),
          });
          const where = `width ${width}, ${rowCount} rows, text ${String(withText)}, long ${String(long)}`;
          assert.equal(rows.length, rowCount + 2, where);
          rows.forEach((row, i) => assert.equal(visibleLen(row), width, `${where}, row ${i}`));
        }
      }
    }
  }
});

test("a content row wider than the box is cut to fit", () => {
  const rows = box({ content: ["a question far too long for this box"], width: 24 });
  const plain = stripAnsi(rows[1]!);
  assert.equal(visibleLen(rows[1]!), 24);
  assert.ok(plain.includes("…"), "the cut is marked");
  assert.ok(plain.endsWith(" │"));
});

test("stripAnsi reads like a rounded box, titles in the top and the footer in the bottom", () => {
  const rows = box({
    width: 40,
    title: `${CYAN}${BOLD}❯${RESET}`,
    titleRight: "ash/swift",
    footerRight: "12s · 1 queued",
  });
  const plain = rows.map(stripAnsi);
  assert.equal(plain.length, 3);

  assert.ok(plain[0]!.startsWith("╭"));
  assert.ok(plain[0]!.endsWith("╮"));
  assert.match(plain[0]!, /❯ ─+ ash\/swift/u, "a dash between the two titles");

  assert.ok(plain[1]!.startsWith("│"));
  assert.ok(plain[1]!.endsWith("│"));
  assert.ok(plain[1]!.includes("hi"));

  assert.ok(plain[2]!.startsWith("╰"));
  assert.ok(plain[2]!.endsWith("╯"));
  assert.match(plain[2]!, /─ 12s · 1 queued ─╯$/u);
});

test("the titles give way, the right one first, and the box keeps its shape", () => {
  const plain = renderFocusBox({
    content: ["hi"],
    width: 14,
    color: CYAN,
    title: "❯ question asked in a long mode",
    titleRight: "ash/swift",
    footerRight: "12s · 1 queued",
    frame: 0,
    animation: "off",
  }).map(stripAnsi);

  assert.equal(plain[0]!.length, 14);
  assert.ok(plain[0]!.startsWith("╭─"));
  assert.ok(plain[0]!.endsWith("─╮"));
  assert.ok(plain[0]!.includes("❯"));
  assert.ok(!plain[0]!.includes("ash/swift"), "the right title is the one cut");
  assert.equal(plain[2]!.length, 14);
  assert.ok(plain[2]!.endsWith("─╯"));
});

test("\"off\" leaves every border cell the key's colour — nothing bold, nothing dim", () => {
  const rows = box({ title: "❯", titleRight: "ash/swift", footerRight: "12s", animation: "off" });
  for (const cell of frameCells(rows)) {
    assert.equal(cell.sgr, CYAN, `border ${cell.ch} at row ${cell.row} col ${cell.col}`);
  }
});

test("\"pulse\": the whole frame breathes from dim to bright and back", () => {
  const at = (frame: number): { sgr: string; ch: string; row: number; col: number }[] =>
    frameCells(box({ frame, animation: "pulse", title: "❯" }));

  for (const cell of at(0)) assert.equal(cell.sgr, DIM + CYAN, "frame 0 is dim");
  for (const cell of at(6)) assert.equal(cell.sgr, CYAN, "frame 6 is halfway up");
  for (const cell of at(12)) assert.equal(cell.sgr, BOLD + CYAN, "frame 12 is bright");
  for (const cell of at(25)) assert.equal(cell.sgr, DIM + CYAN, "frame 25 starts the next breath");
});

test("\"light\" starts at the top-left corner and moves on clockwise", () => {
  const width = 20;
  const content = ["hi"];
  const lit = (rows: string[]): { row: number; col: number; ch: string }[] =>
    frameCells(rows).filter((cell) => cell.sgr === BOLD + CYAN);

  // Perimeter 2 * 20 + 2 * 1 = 42. Frame 0 puts the head on cell 0, so the
  // corner and the cell before it — the left border of the first row — are lit.
  const first = lit(box({ width, content, frame: 0, animation: "light" }));
  assert.deepEqual(first.map((cell) => cell.ch), ["╭", "│"]);
  assert.deepEqual(first.map((cell) => [cell.row, cell.col]), [[0, 0], [1, 0]]);

  // Frame 10: head = floor(10 * 42 / 30) = 14, so the lit pair has moved to
  // columns 13 and 14 of the top border and the corner is behind it.
  const later = box({ width, content, frame: 10, animation: "light" });
  assert.equal(cells(later[0]!)[0]!.sgr, DIM + CYAN, "the corner is no longer bright");
  const moving = lit(later);
  assert.equal(moving.length, 2);
  assert.deepEqual(moving.map((cell) => [cell.row, cell.col]), [[0, 13], [0, 14]]);
});

test("a content row's own colour stops at the border", () => {
  const rows = box({ content: [`${RED}red question`], width: 24 });
  const row = rows[1]!;
  const right = row.lastIndexOf("│");
  const resetAfterColour = row.indexOf(RESET, row.indexOf(RED));

  assert.ok(resetAfterColour !== -1 && resetAfterColour < right, "a reset sits before the right border");
  const rightBorder = cells(row).at(-1)!;
  assert.equal(rightBorder.ch, "│");
  assert.equal(rightBorder.sgr, CYAN, "the red is gone by the border");
});
