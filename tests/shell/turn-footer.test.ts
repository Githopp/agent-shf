/**
 * The turn's footer, driven end to end: the renderer's events, its surfaces
 * wired to a TurnDock over a real terminal emulator, and the screen read back
 * — what the footer does only makes sense as rows on a screen.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import xtermHeadless from "@xterm/headless";
import type { RenderSurface } from "../../src/utils/compositor.js";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-turn-footer-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { Terminal } = xtermHeadless;

const { createCore } = await import("../../src/core/index.js");
const { registerShellHandlers } = await import("../../src/shell/index.js");
const { TurnDock } = await import("../../src/shell/turn-dock.js");
const { registerTurnDockSurface } = await import("../../src/shell/tui-renderer.js");
type EventBus = import("../../src/core/event-bus.js").EventBus;
type Compositor = import("../../src/utils/compositor.js").Compositor;

const COLS = 60;
const ROWS = 12;
const SCROLLBACK = 200;

interface Harness {
  bus: EventBus;
  compositor: Compositor;
  dock: InstanceType<typeof TurnDock>;
  /** What `input:turn-prompt` answers: the mode's prompt line and its caret. */
  prompt: { line: string; cursor: number };
  /** Let the terminal finish parsing everything written so far. */
  flush(): Promise<void>;
  /** The visible rows, top to bottom. */
  screen(): string[];
  /** The rows that scrolled off the top. */
  scrollback(): string[];
  cursor(): { x: number; y: number };
  kill(): void;
}

function harness(): Harness {
  const term = new Terminal({
    cols: COLS,
    rows: ROWS,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });

  const pending: Promise<void>[] = [];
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
    columns: COLS,
    rows: ROWS,
    onResize: () => () => {},
  };
  const dock = new TurnDock(base);

  const core = createCore({});
  const ctx = core.extensionContext({ quit() {} });
  registerShellHandlers(ctx);
  const compositor = ctx.shell!.compositor;
  compositor.setDefault("agent", dock.surface);
  compositor.setDefault("query", dock.surface);
  compositor.setDefault("status", dock.surface);
  // The compositor hands back a wrapper around what it is given, so tell the
  // renderer which surface the agent stream really is — as activateShell does.
  registerTurnDockSurface(dock, compositor.surface("agent"));
  ctx.define("turn-dock", () => dock);
  const prompt = { line: "> typed", cursor: 7 };
  ctx.define("input:turn-prompt", () => prompt);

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
    for (let y = buffer.viewportY; y < buffer.viewportY + ROWS; y++) {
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

  return {
    bus: ctx.bus,
    compositor,
    dock,
    prompt,
    flush,
    screen,
    scrollback,
    cursor: () => ({ x: term.buffer.active.cursorX, y: term.buffer.active.cursorY }),
    kill: () => core.kill(),
  };
}

/** A turn asked from an input mode: its sign and colour come with the query. */
function modeTurn(h: Harness, query = "what is it"): void {
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "❯", color: "\x1b[36m" });
  h.bus.emit("agent:query", { query });
}

/** Every row a line of text could be on: the scrollback, then the screen. */
function everything(h: Harness): string[] {
  return [...h.scrollback(), ...h.screen()];
}

/** The footer's rows: the last two non-empty ones, wherever the output stops
 *  (the footer follows it down, and only sits on the last rows once the screen
 *  is full). */
function footerRows(h: Harness): string[] {
  return h.screen().filter((line) => line !== "").slice(-2);
}

test("a turn from a mode pins a footer: the spinner, and under it your prompt line", async () => {
  const h = harness();
  modeTurn(h);
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "line 1\nline 2\n" }] });
  await h.flush();

  const shown = h.screen();
  assert.ok(shown.some((line) => line.includes("line 1")), `the answer is on the screen:\n${shown.join("\n")}`);

  const footer = footerRows(h);
  assert.equal(footer.length, 2, `the footer is there:\n${shown.join("\n")}`);
  const [status, prompt] = footer;
  assert.match(status!, /Thinking\.\.\./, `the status line under the answer:\n${shown.join("\n")}`);
  assert.equal(prompt, "> typed", "the prompt line under the status line");

  // The caret waits in the prompt line, where you type — 7 columns in.
  assert.deepEqual(h.cursor(), { x: 7, y: shown.indexOf("> typed") });

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("40 lines scroll above the footer, which stays on the bottom two rows", async () => {
  const h = harness();
  modeTurn(h);
  const text = `${Array.from({ length: 40 }, (_, i) => `out ${String(i + 1).padStart(2, "0")}`).join("\n")}\n`;
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text }] });
  await h.flush();

  const shown = h.screen();
  assert.match(shown[ROWS - 2]!, /Thinking\.\.\./, `the status line is the second to last row:\n${shown.join("\n")}`);
  assert.equal(shown[ROWS - 1]!.trim(), "> typed", "the prompt line is the last row");

  // One footer only: no stale copy of it above, none in the scrollback.
  const above = [...h.scrollback(), ...shown.slice(0, ROWS - 2)];
  assert.equal(above.some((line) => line.includes("Thinking")), false, `the footer is drawn once:\n${above.join("\n")}`);
  // The early lines were pushed up, not lost.
  assert.ok(h.scrollback().some((line) => line.trim() === "out 01"), "the first line reached the scrollback");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("the footer is gone once the turn ends", async () => {
  const h = harness();
  modeTurn(h);
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer\n" }] });
  h.bus.emit("agent:response-done", { response: "the answer" });
  await h.flush();
  assert.equal(h.dock.isOpen, true, "pinned while the turn runs");

  h.bus.emit("agent:processing-done", {});
  await h.flush();

  assert.equal(h.dock.isOpen, false, "unpinned with the turn");
  const everywhere = everything(h);
  assert.equal(everywhere.some((line) => line.includes("Thinking")), false, `no status line is left:\n${everywhere.join("\n")}`);
  assert.equal(everywhere.some((line) => line.includes("> typed")), false, `no prompt line is left:\n${everywhere.join("\n")}`);
  h.kill();
});

test("a query with no mode behind it keeps the footer away", async () => {
  const h = harness();
  // A script, a remote session: no input mode announced the query, so there is
  // no prompt line to pin under the answer.
  h.bus.emit("agent:query", { query: "from a script" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "line 1\n" }] });
  await h.flush();

  assert.equal(h.dock.isOpen, false, "the dock stays closed");
  assert.equal(everything(h).some((line) => line.includes("> typed")), false, "and no prompt line is drawn");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("a redirected agent stream keeps the footer off the screen", async () => {
  const h = harness();
  const captured: string[] = [];
  const restore = h.compositor.redirect("agent", {
    write: (text) => { captured.push(text); },
    writeLine: (line) => { captured.push(`${line}\n`); },
    columns: COLS,
    rows: ROWS,
    onResize: () => () => {},
  });
  modeTurn(h);
  await h.flush();

  assert.equal(h.dock.isOpen, false, "the turn's output is not on this screen");

  restore();
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("what you type shows in the footer at once, not at the next tick", async () => {
  const h = harness();
  modeTurn(h);
  await h.flush();
  assert.equal(footerRows(h)[1], "> typed");

  h.prompt.line = "> typed more";
  h.bus.emit("input:steer-draft", { text: "", queued: 0 });
  await h.flush();
  assert.equal(footerRows(h)[1], "> typed more", "the footer was redrawn on the event");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});
