/**
 * Tests for src/shell/turn-dock.ts, driven through a real terminal emulator.
 *
 * The dock's whole point is what the screen ends up looking like, and that
 * depends on how DECSC/DECRC, IND and EL actually interact — so we feed the
 * bytes to xterm and read the grid back rather than asserting on the escapes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import xtermHeadless from "@xterm/headless";
import type { RenderSurface } from "../../src/utils/compositor.js";
import { TurnDock, type DockFrame } from "../../src/shell/turn-dock.js";

const { Terminal } = xtermHeadless;

const COLS = 40;
const ROWS = 10;
const SCROLLBACK = 100;

function makeHarness(lines: string[], cursor?: { row: number; col: number }) {
  const term = new Terminal({
    cols: COLS,
    rows: ROWS,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });

  const pending: Promise<void>[] = [];
  let cols = COLS;
  let rows = ROWS;
  const resizeCbs: ((cols: number, rows: number) => void)[] = [];

  const write = (text: string): void => {
    pending.push(new Promise<void>((done) => {
      // The shell's surface already turns \n into \r\n before it reaches the
      // tty; do the same so the dock's bytes are what a real terminal sees.
      term.write(text.replace(/(?<!\r)\n/g, "\r\n"), () => done());
    }));
  };

  const base: RenderSurface = {
    write,
    writeLine: (line) => write(line + "\n"),
    get columns() { return cols; },
    get rows() { return rows; },
    onResize(cb) {
      resizeCbs.push(cb);
      return () => {
        const i = resizeCbs.indexOf(cb);
        if (i !== -1) resizeCbs.splice(i, 1);
      };
    },
  };

  const frame: DockFrame = { lines, cursor };
  const dock = new TurnDock(base);

  // xterm parses asynchronously; nothing is readable until every queued write
  // has called back.
  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      for (const p of pending.splice(0)) await p;
    }
  };

  const screen = (): string[] => {
    const buffer = term.buffer.active;
    const out: string[] = [];
    for (let y = buffer.viewportY; y < buffer.viewportY + rows; y++) {
      out.push(buffer.getLine(y)?.translateToString(true) ?? "");
    }
    return out;
  };

  const scrollback = (): string[] => {
    const buffer = term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < buffer.viewportY; y++) {
      out.push(buffer.getLine(y)?.translateToString(true) ?? "");
    }
    return out;
  };

  const cursorAt = () => ({ x: term.buffer.active.cursorX, y: term.buffer.active.cursorY });

  const resize = (newCols: number, newRows: number): void => {
    cols = newCols;
    rows = newRows;
    term.resize(newCols, newRows);
    for (const cb of resizeCbs) cb(newCols, newRows);
  };

  return { term, base, frame, dock, flush, screen, scrollback, cursorAt, resize };
}

test("open pins the footer under the output, with the frame's caret", async () => {
  const h = makeHarness(["status", "> typed"], { row: 1, col: 7 });
  h.dock.open(() => h.frame);
  assert.equal(h.dock.isOpen, true);

  h.dock.surface.write("line 1\nline 2\n");
  await h.flush();

  assert.deepEqual(h.screen(), [
    "line 1",
    "line 2",
    "status",
    "> typed",
    "",
    "",
    "",
    "",
    "",
    "",
  ]);
  assert.deepEqual(h.cursorAt(), { x: 7, y: 3 });
});

test("30 lines push the footer to the bottom and the rest into scrollback", async () => {
  const h = makeHarness(["status", "> typed"]);
  h.dock.open(() => h.frame);
  for (let i = 1; i <= 30; i++) h.dock.surface.write(`out ${String(i).padStart(2, "0")}\n`);
  await h.flush();

  const shown = h.screen();
  assert.deepEqual(shown.slice(8), ["status", "> typed"]);
  assert.deepEqual(shown.slice(0, 8), [
    "out 23",
    "out 24",
    "out 25",
    "out 26",
    "out 27",
    "out 28",
    "out 29",
    "out 30",
  ]);
  // No stale footer may survive anywhere — not in the rows above the live one,
  // not as scrollback — and the early lines must still be reachable up there.
  const stale = [...h.scrollback(), ...shown.slice(0, 8)];
  assert.equal(stale.some((line) => line.includes("status")), false);
  assert.equal(stale.some((line) => line.includes("> typed")), false);
  const early = h.scrollback();
  assert.equal(early[0], "out 01");
  assert.equal(early[21], "out 22");
});

test("a partial line continues on its row and the footer stays below it", async () => {
  const h = makeHarness(["status", "> typed"]);
  h.dock.open(() => h.frame);

  h.dock.surface.write("tool line");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["tool line", "status", "> typed"]);

  h.dock.surface.write(" ✓\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["tool line ✓", "status", "> typed"]);
});

test("update() redraws the footer in place and leaves the output alone", async () => {
  const h = makeHarness(["working", "> old"]);
  h.dock.open(() => h.frame);
  h.dock.surface.write("output\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["output", "working", "> old"]);

  h.frame.lines = ["done", "> new"];
  h.dock.update();
  await h.flush();

  assert.deepEqual(h.screen().slice(0, 4), ["output", "done", "> new", ""]);
  const shown = h.screen().join("\n");
  assert.equal(shown.includes("working"), false);
  assert.equal(shown.includes("> old"), false);
});

test("close() clears the footer, shows the cursor and lets writes through", async () => {
  const h = makeHarness(["status", "> typed"]);
  h.dock.open(() => h.frame);
  h.dock.surface.write("line 1\nline 2\n");
  await h.flush();

  h.dock.close();
  await h.flush();

  assert.equal(h.dock.isOpen, false);
  assert.deepEqual(h.screen().slice(0, 4), ["line 1", "line 2", "", ""]);
  assert.deepEqual(h.cursorAt(), { x: 0, y: 2 });

  h.dock.surface.write("after\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["line 1", "line 2", "after"]);
  assert.deepEqual(h.cursorAt(), { x: 0, y: 3 });
});

test("suspend() hands the screen back, resume() takes it again below", async () => {
  const h = makeHarness(["status", "> typed"]);
  h.dock.open(() => h.frame);
  h.dock.surface.write("line 1\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["line 1", "status", "> typed"]);

  h.dock.suspend();
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["line 1", "", ""]);

  h.dock.surface.write("$ echo hi\nhi\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 4), ["line 1", "$ echo hi", "hi", ""]);

  h.dock.resume();
  await h.flush();
  // The dock cannot know where the shell left the cursor, so it keeps one row
  // free rather than drawing over it.
  assert.deepEqual(h.screen().slice(0, 6), ["line 1", "$ echo hi", "hi", "", "status", "> typed"]);
});

test("a footer line wider than the screen is cut, never wrapped", async () => {
  const h = makeHarness(["x".repeat(80), "> typed"]);
  h.dock.open(() => h.frame);
  h.dock.surface.write("output\n");
  await h.flush();

  const shown = h.screen();
  assert.equal(shown[0], "output");
  assert.equal(shown[1], "x".repeat(COLS - 2) + "…");
  assert.equal(shown[2], "> typed");
  assert.equal(shown[3], "");
});

test("text from outside in the footer cannot clear or move what is on the screen", async () => {
  const h = makeHarness(["$ cat \x1b[2J\x1b[H\x1b]0;title\x07notes.txt", "one\ntwo\r> typed"]);
  h.dock.open(() => h.frame);
  h.dock.surface.write("output\n");
  await h.flush();

  assert.deepEqual(h.screen().slice(0, 4), ["output", "$ cat notes.txt", "onetwo> typed", ""]);
});

test("a resize redraws the footer at the new width", async () => {
  const h = makeHarness(["40 cols", "> typed"]);
  h.dock.open((columns) => ({ lines: [`${columns} cols`, "> typed"] }));
  h.dock.surface.write("output\n");
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["output", `${COLS} cols`, "> typed"]);

  h.resize(30, ROWS);
  await h.flush();
  assert.deepEqual(h.screen().slice(0, 3), ["output", "30 cols", "> typed"]);
});
