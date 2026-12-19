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
  /** Wrap a named handler, the way an overlay that owns the display does. */
  advise: (name: string, wrapper: (next: (...args: any[]) => any, ...args: any[]) => any) => () => void;
  /** Let the terminal finish parsing everything written so far. */
  flush(): Promise<void>;
  /** The visible rows, top to bottom. */
  screen(): string[];
  /** The rows that scrolled off the top. */
  scrollback(): string[];
  /** Every byte written to the terminal so far, in order — a dock frame is one write. */
  writes: string[];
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
  const writes: string[] = [];
  const write = (text: string): void => {
    writes.push(text);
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
  // The dock is offered only while the agent stream still lands on this
  // screen: an overlay or a remote session redirects it, and gets no footer.
  // (The compositor wraps what it is given, so compare the wrapper.)
  const wired = compositor.surface("agent");
  ctx.define("turn-dock", () => (compositor.surface("agent") === wired ? dock : null));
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
    advise: ctx.advise,
    flush,
    screen,
    scrollback,
    writes,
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

// ── Focus: the question's box while the turn runs, the turn when it ends ──

/** Wait for the footer's own tick or two (it spins a frame every 80 ms). */
function nextFrames(): Promise<void> {
  return new Promise((done) => setTimeout(done, 200));
}

/** The dock's frames among the bytes written since `from`: each is one write. */
function framesSince(h: Harness, from: number): string[] {
  return h.writes.slice(from).filter((text) => text.startsWith("\x1b[?2026h") && text.includes("\r\x1b[2K"));
}

/** A frame's top row — the box's top border, as it was written. */
function topBorder(frame: string): string {
  return frame.split("\r\x1b[2K")[1]!.split("\x1b[1B")[0]!;
}

/** True when some row of the screen or the scrollback holds `text`. */
function shows(h: Harness, text: string): boolean {
  return everything(h).some((line) => line.includes(text));
}

test("a focus turn shows only the question's box and your prompt: the work, and the answer, come at the end", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "what is it");
  h.bus.emit("agent:thinking-chunk", { text: "thinking about it" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "let me look\n" }] });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "ls" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "secret-output\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the final answer\n" }] });
  h.bus.emit("agent:response-done", { response: "the final answer" });
  await h.flush();

  const shown = h.screen();
  const during = everything(h);
  assert.ok(shown.some((line) => line.includes("what is it")), `the question's box is there:\n${shown.join("\n")}`);
  assert.ok(shown.some((line) => line.includes("╭")), "the frame's top left corner");
  assert.ok(shown.some((line) => line.includes("╰")), "the frame's bottom left corner");
  assert.equal(shown.filter((line) => line !== "").at(-1), "> typed",
    `the prompt line closes the footer:\n${shown.join("\n")}`);
  assert.deepEqual(h.cursor(), { x: 7, y: shown.indexOf("> typed") }, "the caret sits in the prompt line");
  for (const hidden of ["thinking about it", "secret-output", "let me look", "the final answer"]) {
    assert.equal(during.some((line) => line.includes(hidden)), false, `${hidden} is nowhere:\n${during.join("\n")}`);
  }
  assert.equal(h.dock.isOpen, true, "the footer is still pinned");

  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const after = everything(h);
  assert.equal(after.filter((line) => line.includes("what is it")).length, 1, `the static box, once:\n${after.join("\n")}`);
  assert.ok(after.some((line) => line.includes("the final answer")), `the answer, at the end:\n${after.join("\n")}`);
  for (const hidden of ["let me look", "secret-output", "thinking about it"]) {
    assert.equal(after.some((line) => line.includes(hidden)), false, `${hidden} stays out:\n${after.join("\n")}`);
  }
  assert.equal(shows(h, "> typed"), false, "no prompt line is left");
  assert.equal(h.dock.isOpen, false, "the footer is gone");
  h.kill();
});

test("a focus turn that ends keeps the time it took in its box: only the last question's box has it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "first question");
  h.bus.emit("agent:query", { query: "second question" });
  t.mock.timers.tick(12_400);
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer\n" }] });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const after = everything(h);
  const bottoms = after.filter((line) => line.startsWith("╰"));
  assert.equal(bottoms.length, 2, `two boxes are drawn:\n${after.join("\n")}`);
  assert.doesNotMatch(bottoms[0]!, /\d+s/, "the first question's box has no time");
  assert.match(bottoms[1]!, /─ 12s ╯$/, `the last one keeps the turn's time:\n${after.join("\n")}`);
  h.kill();
});

test("a message steered into a focus turn shows in the box at once, and both questions are drawn after it", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "first question");
  await h.flush();
  assert.ok(h.screen().some((line) => line.includes("first question")), "the first question is in the box");

  h.bus.emit("agent:query", { query: "second question" });
  await h.flush();
  assert.ok(h.screen().some((line) => line.includes("second question")), `the box shows the newest:\n${h.screen().join("\n")}`);
  assert.equal(h.screen().some((line) => line.includes("first question")), false, "and only the newest");

  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "both answered\n" }] });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  assert.ok(shows(h, "first question"), `the first question is drawn too:\n${everything(h).join("\n")}`);
  assert.ok(shows(h, "second question"), "and the second");
  assert.ok(shows(h, "both answered"), "with the answer");
  h.kill();
});

test("a command staged in a focus turn waits for the end, then reads as a line at your prompt", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "list the files");
  h.bus.emit("agent:tool-started", {
    title: "suggest_command", name: "suggest_command", toolCallId: "call-1", kind: "execute", rawInput: { command: "git status" },
  });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  await h.flush();
  assert.equal(shows(h, "at your prompt:"), false, "nothing is staged on the screen yet");
  assert.equal(shows(h, "git status"), false, "the command waits too");

  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const staged = everything(h).filter((line) => line.includes("at your prompt:"));
  assert.equal(staged.length, 1, `one staged line:\n${everything(h).join("\n")}`);
  assert.match(staged[0]!, /at your prompt:.*git status/);
  assert.equal(everything(h).filter((line) => line.includes("git status")).length, 1, "the command, once");
  assert.equal(shows(h, "✓"), false, "no ✓: nothing ran");
  h.kill();
});

test("an error in a focus turn is drawn with the turn when it ends", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "ask the backend");
  h.bus.emit("agent:error", { message: "the backend said no" });
  await h.flush();
  assert.equal(shows(h, "the backend said no"), false, `not while it runs:\n${everything(h).join("\n")}`);

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  assert.ok(shows(h, "the backend said no"), `the error is drawn:\n${everything(h).join("\n")}`);
  assert.ok(shows(h, "Error:"), "as an error line");
  h.kill();
});

test("switching out of focus mid-turn draws what the stretch held back, once each, before what comes later", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "what is it");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "earlier text\n" }] });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "tool output line\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  await h.flush();

  // While the stretch runs none of it is drawn; the footer shows the box.
  assert.equal(shows(h, "earlier text"), false, "the stretch draws nothing yet");
  assert.ok(footerRows(h)[0]!.includes("╰"), `the footer shows the box:\n${h.screen().join("\n")}`);

  h.bus.emit("output:mode", { mode: "normal" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "later text\n" }] });
  await h.flush();

  // The footer is the spinner again, not the box.
  assert.match(footerRows(h)[0]!, /Thinking\.\.\./, `the footer is the spinner again:\n${h.screen().join("\n")}`);
  assert.equal(footerRows(h)[1], "> typed");

  // The question box, the earlier text, the tool line and its output are
  // drawn once each, in order, before the output that came after the switch.
  const rows = everything(h);
  const drawn = rows.join("\n");
  const held = ["what is it", "earlier text", "bash", "tool output line", "later text"];
  for (const text of held) {
    assert.equal(rows.filter((line) => line.includes(text)).length, 1, `${text} is drawn once:\n${drawn}`);
  }
  const order = held.map((text) => drawn.indexOf(text));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), `in the order they came:\n${drawn}`);

  // The turn ends without drawing any of it a second time.
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  const after = everything(h);
  for (const text of held) {
    assert.equal(after.filter((line) => line.includes(text)).length, 1, `${text} is still drawn once:\n${after.join("\n")}`);
  }
  h.kill();
});

test("switching from focus to clean mid-turn draws the held-back text, but no tool lines or tool output", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "clean switch");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "hidden text\n" }] });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "secret output\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  await h.flush();
  assert.equal(shows(h, "hidden text"), false, "nothing is drawn while the stretch runs");

  h.bus.emit("output:mode", { mode: "clean" });
  await h.flush();

  const drawn = everything(h).join("\n");
  assert.ok(shows(h, "hidden text"), `the text the stretch held back is drawn:\n${drawn}`);
  assert.ok(shows(h, "clean switch"), `the question box, as clean draws it:\n${drawn}`);
  assert.equal(shows(h, "bash"), false, `no tool line in clean:\n${drawn}`);
  assert.equal(shows(h, "secret output"), false, `no tool output in clean:\n${drawn}`);
  assert.equal(shows(h, "✓"), false, `no ✓ in clean:\n${drawn}`);
  assert.match(footerRows(h)[0]!, /Thinking\.\.\./, "the footer is the spinner again");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("a replayed ✓ shows the time the tool really took, and a tool still running keeps its real start", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "timed");
  t.mock.timers.tick(5_000);
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo one" },
  });
  t.mock.timers.tick(7_000);
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  t.mock.timers.tick(3_000);
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-2", kind: "execute", rawInput: { command: "echo two" },
  });
  // The switch comes later than the events: the replay must draw with the
  // events' own times, not the switch's.
  t.mock.timers.tick(5_000);
  h.bus.emit("output:mode", { mode: "normal" });
  // call-2 is still running after the replay: its ✓ counts from its real
  // start, not from the replay.
  t.mock.timers.tick(10_000);
  h.bus.emit("agent:tool-completed", { toolCallId: "call-2", exitCode: 0 });
  await h.flush();

  const checks = everything(h).filter((line) => line.includes("✓"));
  assert.equal(checks.length, 2, `both ✓s are drawn:\n${everything(h).join("\n")}`);
  // call-1 ran 5s→12s: 7s, though the switch came at 20s. call-2 started at
  // 15s and completed at 30s: 15s, though the replay ran at 20s.
  assert.ok(checks.some((line) => line.includes("7s")), `the replayed ✓ keeps the recorded duration:\n${checks.join("\n")}`);
  assert.ok(checks.some((line) => line.includes("15s")), `the still-running tool keeps its real start:\n${checks.join("\n")}`);
  assert.equal(checks.some((line) => line.includes("10s") || line.includes("20s") || line.includes("25s")), false,
    `no replay-time durations:\n${checks.join("\n")}`);

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  h.kill();
});

test("switching into focus mid-turn ends the output cleanly, draws nothing more, and draws the answer at the end", async () => {
  const h = harness();
  modeTurn(h, "stay quiet");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "earlier text\n" }] });
  await h.flush();
  assert.ok(shows(h, "earlier text"), "drawn live before the switch");

  h.bus.emit("output:mode", { mode: "focus" });
  await h.flush();
  // What was drawn stays; the footer shows the box with the turn's question.
  assert.ok(shows(h, "earlier text"), "the earlier output stays");
  assert.ok(footerRows(h)[0]!.includes("╰"), `the footer shows the box:\n${h.screen().join("\n")}`);
  assert.equal(footerRows(h)[1], "> typed");

  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "secret-output\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the final answer\n" }] });
  await h.flush();

  const during = everything(h).join("\n");
  assert.equal(shows(h, "secret-output"), false, `the tool output is nowhere while the turn runs:\n${during}`);
  assert.equal(shows(h, "bash"), false, `no tool line either:\n${during}`);
  assert.equal(shows(h, "the final answer"), false, `the answer waits for the end:\n${during}`);

  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const after = everything(h);
  assert.ok(after.some((line) => line.includes("the final answer")), `the answer is drawn at the end:\n${after.join("\n")}`);
  assert.equal(after.filter((line) => line.includes("stay quiet")).length, 1,
    `the question box is drawn once in total:\n${after.join("\n")}`);
  assert.equal(shows(h, "secret-output"), false, "the tool output stays out");
  h.kill();
});

test("normal → focus → full in one turn: the focus stretch is replayed as full draws it", async () => {
  const h = harness();
  modeTurn(h, "cycle");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "before focus\n" }] });
  h.bus.emit("output:mode", { mode: "focus" });
  h.bus.emit("agent:thinking-chunk", { text: "pondering it all" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "during focus\n" }] });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  await h.flush();
  assert.equal(shows(h, "during focus"), false, "the stretch draws nothing");
  assert.equal(shows(h, "pondering it all"), false, "neither does the thinking");

  h.bus.emit("output:mode", { mode: "full" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "after full\n" }] });
  await h.flush();

  const rows = everything(h);
  const drawn = rows.join("\n");
  // full shows the thinking text the stretch held back, and the tool line.
  assert.ok(shows(h, "pondering it all"), `full draws the held-back thinking:\n${drawn}`);
  assert.ok(shows(h, "bash"), `the tool line is replayed:\n${drawn}`);
  const held = ["cycle", "before focus", "pondering it all", "during focus", "bash", "after full"];
  for (const text of held) {
    assert.equal(rows.filter((line) => line.includes(text)).length, 1, `${text} is drawn once:\n${drawn}`);
  }
  const order = held.map((text) => drawn.indexOf(text));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), `in the order they came:\n${drawn}`);

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  const after = everything(h);
  for (const text of held) {
    assert.equal(after.filter((line) => line.includes(text)).length, 1, `${text} is still drawn once:\n${after.join("\n")}`);
  }
  h.kill();
});

test("a question steered in during a mid-turn focus stretch is drawn when the turn ends", async () => {
  const h = harness();
  modeTurn(h, "first question");
  h.bus.emit("output:mode", { mode: "focus" });
  await h.flush();
  assert.ok(footerRows(h)[0]!.includes("╰"), `the footer shows the box:\n${h.screen().join("\n")}`);

  h.bus.emit("agent:query", { query: "second question" });
  await h.flush();
  // The footer's box shows the newest question; the output has only the
  // first question's box, drawn live before the switch.
  assert.ok(shows(h, "second question"), `the box shows the newest:\n${h.screen().join("\n")}`);

  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer\n" }] });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const after = everything(h);
  assert.equal(after.filter((line) => line.includes("first question")).length, 1,
    `the first question's box was drawn live, once:\n${after.join("\n")}`);
  assert.equal(after.filter((line) => line.includes("second question")).length, 1,
    `the steered question is drawn at the end, once:\n${after.join("\n")}`);
  assert.ok(after.some((line) => line.includes("the answer")), `with the answer:\n${after.join("\n")}`);
  h.kill();
});

test("the focus frame stands still with the animation off, and the light moves otherwise", async () => {
  // off: every frame's top border is the same, character for character.
  const still = harness();
  still.bus.emit("output:focus-animation", { animation: "off" });
  still.bus.emit("output:mode", { mode: "focus" });
  modeTurn(still, "still frame");
  await still.flush();
  const topRowOf = (h: Harness): string => {
    const row = h.screen().find((line) => line.includes("╭"));
    assert.ok(row, `the footer's box is on the screen:\n${h.screen().join("\n")}`);
    return row;
  };
  const firstTop = topRowOf(still);
  await nextFrames();
  still.dock.update();
  await still.flush();
  assert.equal(topRowOf(still), firstTop, `the still frame's top row does not change:\n${still.screen().join("\n")}`);
  still.bus.emit("agent:processing-done", {});
  await still.flush();
  still.kill();

  // light: the same row's bytes differ from one frame to the next.
  const moving = harness();
  moving.bus.emit("output:focus-animation", { animation: "light" });
  moving.bus.emit("output:mode", { mode: "focus" });
  modeTurn(moving, "a light runs");
  await moving.flush();
  const from = moving.writes.length;
  await nextFrames();
  await moving.flush();
  const frames = framesSince(moving, from);
  assert.ok(frames.length >= 2, `${frames.length} frames were drawn in 200 ms`);
  assert.notEqual(topBorder(frames[frames.length - 1]!), topBorder(frames[0]!), "the light moved: the bytes differ");
  moving.bus.emit("agent:processing-done", {});
  await moving.flush();
  moving.kill();
});

test("a focus turn that ends while drawing is suppressed still ends: the next turn is drawn", async () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  modeTurn(h, "first question");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "first answer\n" }] });
  h.bus.emit("agent:response-done", { response: "first answer" });
  await h.flush();

  // An overlay owns the display while the turn ends: nothing of it is drawn,
  // and the turn's focus state has to end anyway.
  const restore = h.advise("tui:should-render-agent", () => false);
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  restore();

  assert.equal(h.dock.isOpen, false, "the footer went with the turn");
  assert.equal(shows(h, "first answer"), false, `nothing of the turn was drawn:\n${everything(h).join("\n")}`);

  // The turn after it is a normal one: its query must not be taken for a
  // steered message of the turn before, or the whole turn is swallowed.
  h.bus.emit("output:mode", { mode: "normal" });
  modeTurn(h, "second question");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "second answer\n" }] });
  await h.flush();

  const during = everything(h);
  assert.ok(during.some((line) => line.includes("second question")), `the second turn is drawn as it runs:\n${during.join("\n")}`);
  assert.ok(during.some((line) => line.includes("second answer")), `its answer too, live:\n${during.join("\n")}`);
  assert.equal(footerRows(h)[1], "> typed", `the footer is the ordinary one:\n${h.screen().join("\n")}`);

  h.bus.emit("agent:response-done", { response: "second answer" });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const after = everything(h);
  assert.equal(after.filter((line) => line.includes("second question")).length, 1, `the second question, once:\n${after.join("\n")}`);
  assert.equal(after.filter((line) => line.includes("second answer")).length, 1, `the second answer, once:\n${after.join("\n")}`);
  assert.equal(h.dock.isOpen, false, "and the footer is gone at the end");
  h.kill();
});
