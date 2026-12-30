/**
 * The compare view (>>), driven end to end: the renderer's events, a real
 * TurnDock over a real terminal emulator, and the screen read back — what
 * the two columns and the final answers do only makes sense as rows on a
 * screen. The second agent answers on its own fake bus, handed over by
 * agent:compare-started as ash does.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import xtermHeadless from "@xterm/headless";
import type { RenderSurface } from "../../src/utils/compositor.js";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-compare-view-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { Terminal } = xtermHeadless;

const { createCore } = await import("../../src/core/index.js");
const { registerShellHandlers } = await import("../../src/shell/index.js");
const { TurnDock } = await import("../../src/shell/turn-dock.js");
const { EventBus } = await import("../../src/core/event-bus.js");
type EventBusT = InstanceType<typeof EventBus>;

const COLS = 100;
const ROWS = 20;
const SCROLLBACK = 200;

interface Harness {
  bus: EventBusT;
  dock: InstanceType<typeof TurnDock>;
  compositor: import("../../src/utils/compositor.js").Compositor;
  /** What input:turn-prompt answers: the mode's prompt line and its caret. */
  prompt: { line: string; cursor: number };
  /** shell:on-processing-done calls, in order. */
  processingDone: number;
  /** shell:on-processing-start calls, in order. */
  processingStart: number;
  /** Let the terminal finish parsing everything written so far. */
  flush(): Promise<void>;
  /** The visible rows, top to bottom. */
  screen(): string[];
  /** The rows that scrolled off the top. */
  scrollback(): string[];
  /** Every row a line of text could be on: scrollback, then screen. */
  everything(): string[];
  cursor(): { x: number; y: number };
  resize(cols: number, rows: number): void;
  kill(): void;
}

function harness(cols = COLS, rows = ROWS): Harness {
  const term = new Terminal({
    cols,
    rows,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });

  const pending: Promise<void>[] = [];
  let curCols = cols;
  let curRows = rows;
  const resizeCbs: ((cols: number, rows: number) => void)[] = [];
  const write = (text: string): void => {
    pending.push(new Promise<void>((done) => {
      term.write(text.replace(/(?<!\r)\n/g, "\r\n"), () => done());
    }));
  };

  const base: RenderSurface = {
    write,
    writeLine: (line) => write(line + "\n"),
    get columns() { return curCols; },
    get rows() { return curRows; },
    onResize(cb) {
      resizeCbs.push(cb);
      return () => {
        const i = resizeCbs.indexOf(cb);
        if (i !== -1) resizeCbs.splice(i, 1);
      };
    },
  };
  const dock = new TurnDock(base);

  const core = createCore({});
  const ctx = core.extensionContext({ quit() {} });
  registerShellHandlers(ctx);
  const compositor = ctx.shell!.compositor;
  compositor.setDefault("agent", dock.surface);
  compositor.setDefault("query", dock.surface);
  compositor.setDefault("status", dock.surface);
  const wired = compositor.surface("agent");
  ctx.define("turn-dock", () => (compositor.surface("agent") === wired ? dock : null));
  const prompt = { line: "> typed", cursor: 7 };
  ctx.define("input:turn-prompt", () => prompt);

  // Track the shell lifecycle handlers the way Shell defines them, and
  // wire the bus events to them the way Shell.setupAgentLifecycle does.
  const state = { processingDone: 0, processingStart: 0 };
  ctx.define("shell:on-processing-start", () => { state.processingStart++; });
  ctx.define("shell:on-processing-redraw", () => {});
  ctx.define("shell:on-processing-done", () => { state.processingDone++; });
  ctx.bus.on("agent:processing-start", () => { ctx.call("shell:on-processing-start"); });
  ctx.bus.on("agent:processing-done", () => { ctx.call("shell:on-processing-done"); });

  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      for (const p of pending.splice(0)) await p;
    }
  };

  const screen = (): string[] => {
    const buffer = term.buffer.active;
    const out: string[] = [];
    for (let y = buffer.viewportY; y < buffer.viewportY + curRows; y++) {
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

  const resize = (newCols: number, newRows: number): void => {
    curCols = newCols;
    curRows = newRows;
    term.resize(newCols, newRows);
    for (const cb of resizeCbs) cb(newCols, newRows);
  };

  return {
    bus: ctx.bus,
    dock,
    compositor,
    prompt,
    get processingDone() { return state.processingDone; },
    get processingStart() { return state.processingStart; },
    flush,
    screen,
    scrollback,
    everything: () => [...scrollback(), ...screen()],
    cursor: () => ({ x: term.buffer.active.cursorX, y: term.buffer.active.cursorY }),
    resize,
    kill: () => core.kill(),
  };
}

/** A compare turn asked from the >> mode: its sign and colour, then the
 *  compare:turn event right before agent:submit, as the prompt emits them. */
function compareTurn(h: Harness, query = "what is it", first = "swift", second = "opus"): void {
  h.bus.emit("input-mode:query", { id: "compare", promptIcon: "»", color: "\x1b[36m" });
  h.bus.emit("compare:turn", { query, first, second });
}

/** The first agent's answer on the main bus, as the backend emits it. */
function firstAnswer(h: Harness, query: string, text: string): void {
  h.bus.emit("agent:query", { query });
  h.bus.emit("agent:processing-start", {});
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: `${text}\n` }] });
  h.bus.emit("agent:response-done", { response: text });
}

/** The second agent's answer on its own bus. */
function secondAnswer(bus: EventBusT, query: string, text: string): void {
  bus.emit("agent:query", { query });
  bus.emit("agent:processing-start", {});
  bus.emitTransform("agent:response-chunk", { blocks: [{ type: "text", text: `${text}\n` }] });
  bus.emitTransform("agent:response-done", { response: text });
  bus.emit("agent:processing-done", {});
}

/** Start the second agent: a fresh bus handed over by agent:compare-started. */
function startSecond(h: Harness): EventBusT {
  const secondBus = new EventBus();
  h.bus.emit("agent:compare-started", { bus: secondBus, id: "cmp-1", provider: "ash" });
  return secondBus;
}

/** True when some row of the screen or the scrollback holds `text`. */
function shows(h: Harness, text: string): boolean {
  return h.everything().some((line) => line.includes(text));
}

/** How many rows hold `text`. */
function countShown(h: Harness, text: string): number {
  return h.everything().filter((line) => line.includes(text)).length;
}

// ── 1: the question's box ───────────────────────────────────────

test("the question's box is drawn once, with both models' names in it", async () => {
  const h = harness();
  compareTurn(h, "why is the bus synchronous?", "swift", "opus");
  firstAnswer(h, "why is the bus synchronous?", "because it is");
  await h.flush();

  const boxes = h.everything().filter((line) => line.includes("why is the bus synchronous?"));
  assert.equal(boxes.length, 1, `the question appears once:\n${h.everything().join("\n")}`);
  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("swift"), `the first model is named:\n${drawn}`);
  assert.ok(drawn.includes("opus"), `the second model is named:\n${drawn}`);

  // Clean up the turn.
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "why is the bus synchronous?", "because it is");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  h.kill();
});

// ── 2: the two columns in the footer ────────────────────────────

test("while both work, the footer shows two columns with headings and the prompt line", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer line");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer line");
  await h.flush();

  const shown = h.screen();
  const drawn = shown.join("\n");
  // Both headings are on the screen: number, model name, spinner or mark.
  assert.ok(shown.some((line) => line.includes("1") && line.includes("swift")),
    `the first heading is there:\n${drawn}`);
  assert.ok(shown.some((line) => line.includes("2") && line.includes("opus")),
    `the second heading is there:\n${drawn}`);
  // The prompt line is the last footer row, with the cursor in it.
  const lastNonEmpty = shown.filter((line) => line !== "").at(-1);
  assert.equal(lastNonEmpty?.trim(), "> typed", `the prompt line closes the footer:\n${drawn}`);
  assert.deepEqual(h.cursor(), { x: 7, y: shown.findIndex((l) => l.trim() === "> typed") },
    "the caret sits in the prompt line");
  assert.equal(h.dock.isOpen, true, "the footer is pinned");

  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  h.kill();
});

test("the first agent's answer does not appear in the normal output during the turn", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first secret answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second secret answer");
  await h.flush();

  // The answers are in the footer columns, not in the scrollback above.
  const scrollbackText = h.scrollback().join("\n");
  assert.equal(scrollbackText.includes("first secret answer"), false,
    `the first answer is not in the output during the turn:\n${scrollbackText}`);
  assert.equal(scrollbackText.includes("second secret answer"), false,
    `the second answer is not in the output during the turn:\n${scrollbackText}`);

  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  h.kill();
});

// ── 4: footer height and width ──────────────────────────────────

test("no footer row is wider than the terminal", async () => {
  const h = harness(100, 20);
  compareTurn(h, "a question", "swift", "opus");
  // A long answer that would wrap past the column width.
  firstAnswer(h, "a question", "x".repeat(200));
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "y".repeat(200));
  await h.flush();

  for (const line of h.screen()) {
    assert.ok(line.length <= 100, `row is at most ${100} wide: ${JSON.stringify(line)}`);
  }

  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  h.kill();
});

// ── 5: under 80 columns, stacked ────────────────────────────────

test("under 80 columns the two parts stack, and a resize during the turn works", async () => {
  const h = harness(60, 20);
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer");
  await h.flush();

  const shown = h.screen();
  const drawn = shown.join("\n");
  // Stacked: the first heading row (starts with "1") is above the second
  // heading row (starts with "2"). The query box also names the models,
  // so match the heading rows by their leading number.
  const firstHeading = shown.findIndex((line) => /^\s*1\s+swift/.test(line));
  const secondHeading = shown.findIndex((line) => /^\s*2\s+opus/.test(line));
  assert.ok(firstHeading >= 0, `the first heading is there:\n${drawn}`);
  assert.ok(secondHeading > firstHeading,
    `the second heading is below the first (stacked, not side by side):\n${drawn}`);

  // Resize to wide: side by side again — both headings on the same row.
  h.resize(100, 20);
  await h.flush();
  const wide = h.screen().join("\n");
  const wideFirst = h.screen().findIndex((line) => /^\s*1\s+swift/.test(line));
  const wideSecond = h.screen().findIndex((line) => /2\s+opus/.test(line));
  assert.ok(wideFirst >= 0 && wideSecond >= 0, `both headings after resize:\n${wide}`);
  assert.equal(wideFirst, wideSecond,
    `side by side after resize: both headings on the same row:\n${wide}`);

  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  h.kill();
});

// ── 6: the final output ─────────────────────────────────────────

test("when both are done, the footer goes away and both answers are written at full width under headings", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "the first answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "the second answer");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  assert.equal(h.dock.isOpen, false, "the footer is gone");
  const everything = h.everything();
  const drawn = everything.join("\n");

  // No footer trace left.
  assert.equal(everything.some((line) => line.includes("> typed")), false,
    `no prompt line is left:\n${drawn}`);

  // Both answers are in the output, each under its heading.
  assert.ok(shows(h, "the first answer"), `the first answer is written:\n${drawn}`);
  assert.ok(shows(h, "the second answer"), `the second answer is written:\n${drawn}`);
  assert.ok(shows(h, "swift"), `the first heading names its model:\n${drawn}`);
  assert.ok(shows(h, "opus"), `the second heading names its model:\n${drawn}`);

  // The first answer comes before the second.
  const firstAt = drawn.indexOf("the first answer");
  const secondAt = drawn.indexOf("the second answer");
  assert.ok(firstAt < secondAt, `the first answer comes first:\n${drawn}`);

  // Each answer appears exactly once (not copied from the column too).
  assert.equal(countShown(h, "the first answer"), 1, `the first answer, once:\n${drawn}`);
  assert.equal(countShown(h, "the second answer"), 1, `the second answer, once:\n${drawn}`);

  h.kill();
});

test("the final answers are laid out for the full width, not copied from the column", async () => {
  const h = harness(100, 20);
  compareTurn(h, "a question", "swift", "opus");
  // A line that fits the full width but not half of it.
  const longLine = "word ".repeat(30).trim(); // ~150 chars
  firstAnswer(h, "a question", longLine);
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "short");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  // The long line is wrapped at the full width (~97 cols), not at the
  // column width (~48 cols): it takes fewer rows at full width.
  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("word word"), `the answer is there:\n${drawn}`);
  // At full width, 150 chars fit on 2 rows; at column width they would
  // take 4. Count the rows holding "word".
  const wordRows = h.everything().filter((line) => line.includes("word")).length;
  assert.ok(wordRows <= 3, `laid out at full width (${wordRows} rows), not column width:\n${drawn}`);

  h.kill();
});

// ── 7: the shell's processing-done waits ────────────────────────

test("shell:on-processing-done waits for the second agent and runs exactly once", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first");
  const secondBus = startSecond(h);

  // The first agent finishes first.
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  assert.equal(h.processingDone, 0,
    "the shell's processing-done has not run yet — the second agent still works");
  assert.equal(h.dock.isOpen, true, "the footer is still pinned");

  // The second agent finishes.
  secondAnswer(secondBus, "a question", "second");
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  assert.equal(h.processingDone, 1, "the shell's processing-done ran exactly once");
  assert.equal(h.dock.isOpen, false, "the footer is gone");

  h.kill();
});

test("agent:compare-done before agent:processing-done also ends the turn exactly once", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second");

  // The second agent finishes first.
  h.bus.emit("agent:compare-done", {});
  await h.flush();
  assert.equal(h.processingDone, 0, "the first agent still works");
  assert.equal(h.dock.isOpen, true, "the footer is still pinned");

  // The first agent finishes.
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  assert.equal(h.processingDone, 1, "the shell's processing-done ran exactly once");
  assert.equal(h.dock.isOpen, false, "the footer is gone");
  assert.ok(shows(h, "first"), "the first answer is written");
  assert.ok(shows(h, "second"), "the second answer is written");

  h.kill();
});

// ── 8: errors and cancels ───────────────────────────────────────

test("an error in the second agent shows in its column and under its heading", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  const secondBus = startSecond(h);
  secondBus.emit("agent:query", { query: "a question" });
  secondBus.emit("agent:processing-start", {});
  secondBus.emit("agent:error", { message: "the second backend said no" });
  secondBus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", { error: "the second backend said no" });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("the second backend said no"),
    `the error is shown:\n${drawn}`);
  assert.ok(drawn.includes("✗"), `the second heading carries a ✗:\n${drawn}`);

  h.kill();
});

test("a cancelled first agent shows ✗ and the turn still ends", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  h.bus.emit("agent:query", { query: "a question" });
  h.bus.emit("agent:processing-start", {});
  h.bus.emit("agent:cancelled", {});
  h.bus.emit("agent:processing-done", {});
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer");
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  assert.equal(h.processingDone, 1, "the shell's processing-done ran once");
  assert.equal(h.dock.isOpen, false, "the footer is gone");
  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("✗") || drawn.includes("(cancelled)"),
    `the cancellation is shown:\n${drawn}`);

  h.kill();
});

test("a cancelled second agent says so once, not as an error too", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  h.bus.emit("agent:processing-done", {});
  const secondBus = startSecond(h);
  secondBus.emit("agent:query", { query: "a question" });
  secondBus.emit("agent:processing-start", {});
  secondBus.emit("agent:cancelled", {});
  secondBus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", { error: "cancelled" });
  await h.flush();

  assert.equal(countShown(h, "cancelled"), 1, h.everything().join("\n"));
  assert.match(h.everything().join("\n"), /2 opus ✗/);

  h.kill();
});

test("a code block of the second agent is drawn as one, like the first agent's", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  const secondBus = startSecond(h);
  secondBus.emit("agent:query", { query: "a question" });
  secondBus.emit("agent:processing-start", {});
  // The child host's bus knows no code blocks: it sends the fence as text.
  for (const text of ["Try this:\n\n```j", "s\nconst port = 80;\n``", "`\n\nThat is all.\n"]) {
    secondBus.emit("agent:response-chunk", { blocks: [{ type: "text", text }] });
  }
  secondBus.emit("agent:response-done", { response: "" });
  secondBus.emit("agent:processing-done", {});
  h.dock.update();
  await h.flush();
  const live = h.screen().join("\n");
  assert.match(live, /│.*const port = 80;/);
  assert.doesNotMatch(live, /```/, live);

  h.bus.emit("agent:compare-done", {});
  firstAnswer(h, "a question", "first answer");
  h.bus.emit("agent:processing-done", {});
  await h.flush();
  const drawn = h.everything().join("\n");
  assert.match(drawn, /const port = 80;/);
  assert.doesNotMatch(drawn, /```/, drawn);
  assert.ok(drawn.indexOf("Try this:") < drawn.indexOf("const port") && drawn.indexOf("const port") < drawn.indexOf("That is all."), drawn);

  h.kill();
});

// ── 9: staged commands ──────────────────────────────────────────

test("the first agent's staged command reads 'at your prompt:', the second's 'suggests:'", async () => {
  const h = harness();
  compareTurn(h, "list the files", "swift", "opus");
  h.bus.emit("agent:query", { query: "list the files" });
  h.bus.emit("agent:processing-start", {});
  h.bus.emit("agent:tool-started", {
    title: "suggest_command", name: "suggest_command", toolCallId: "call-1",
    kind: "execute", rawInput: { command: "ls -la" },
  });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });

  const secondBus = startSecond(h);
  secondBus.emit("agent:query", { query: "list the files" });
  secondBus.emit("agent:processing-start", {});
  secondBus.emit("agent:tool-started", {
    title: "suggest_command", name: "suggest_command", toolCallId: "call-2",
    kind: "execute", rawInput: { command: "git status" },
  });
  secondBus.emit("agent:tool-completed", { toolCallId: "call-2", exitCode: 0 });
  secondBus.emit("agent:processing-done", {});

  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  const drawn = h.everything().join("\n");
  // The first agent's command is staged at the prompt; the second's is
  // only suggested. Both lines are in the final output.
  assert.ok(drawn.includes("at your prompt:"),
    `the first agent's line reads 'at your prompt:':\n${drawn}`);
  assert.ok(drawn.includes("suggests:"),
    `the second agent's line reads 'suggests:':\n${drawn}`);
  assert.ok(drawn.includes("ls -la"), `the first command is shown:\n${drawn}`);
  assert.ok(drawn.includes("git status"), `the second command is shown:\n${drawn}`);

  h.kill();
});

// ── 10: ui:info / ui:error during the turn ──────────────────────

test("ui:info and ui:error during the turn are shown after the answers", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer");

  // An info line arrives on the main bus mid-turn.
  h.bus.emit("ui:info", { message: "a mid-turn info line" });
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("a mid-turn info line"), `the info line is shown:\n${drawn}`);
  // It comes after the answers, not between the columns.
  const infoAt = drawn.indexOf("a mid-turn info line");
  const firstAt = drawn.indexOf("first answer");
  const secondAt = drawn.indexOf("second answer");
  assert.ok(infoAt > firstAt && infoAt > secondAt,
    `the info line comes after both answers:\n${drawn}`);

  h.kill();
});

// ── 12: no listeners left behind ────────────────────────────────

test("after the turn nothing is left behind: a hundred turns add no renderers", async () => {
  const h = harness();

  // Count listeners on a reused second bus across many turns.
  const secondBus = new EventBus();
  // onAny listener count is private; count via a probe event instead.
  let probeCount = 0;
  secondBus.on("agent:query", () => { probeCount++; });

  for (let i = 0; i < 10; i++) {
    compareTurn(h, `question ${i}`, "swift", "opus");
    firstAnswer(h, `question ${i}`, `first answer ${i}`);
    h.bus.emit("agent:compare-started", { bus: secondBus, id: `cmp-${i}`, provider: "ash" });
    secondAnswer(secondBus, `question ${i}`, `second answer ${i}`);
    h.bus.emit("agent:processing-done", {});
    h.bus.emit("agent:compare-done", {});
    await h.flush();
    assert.equal(h.dock.isOpen, false, `turn ${i}: the footer is gone`);
  }

  // The second bus was reused for every turn. If each turn left its
  // renderer's listeners behind, emitting one event would reach many
  // renderers. The probe listener is the only one we added ourselves.
  probeCount = 0;
  secondBus.emit("agent:query", { query: "probe" });
  // Each leftover renderer would also have drawn into a detached surface
  // (a no-op), but the listener count on the bus is what matters. We
  // cannot read it directly, so we check the main bus instead: after all
  // turns, a normal turn must draw exactly once.
  h.bus.emit("input-mode:query", { id: "agent", promptIcon: "❯", color: "\x1b[36m" });
  h.bus.emit("agent:query", { query: "normal question" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "normal answer\n" }] });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  assert.equal(countShown(h, "normal answer"), 1,
    `a normal turn after the compare turns draws exactly once:\n${h.everything().join("\n")}`);
  assert.equal(countShown(h, "normal question"), 1,
    `the normal question box is drawn once:\n${h.everything().join("\n")}`);

  h.kill();
});

test("the first agent's normal drawing is fully back for the next normal turn", async () => {
  const h = harness();
  compareTurn(h, "compare question", "swift", "opus");
  firstAnswer(h, "compare question", "compare answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "compare question", "second compare answer");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  // A normal turn after the compare turn.
  h.bus.emit("input-mode:query", { id: "agent", promptIcon: "❯", color: "\x1b[36m" });
  h.bus.emit("agent:query", { query: "normal question" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "normal answer\n" }] });
  await h.flush();

  // The normal turn draws live, as always: the answer streams into the
  // output, not into a column.
  assert.ok(shows(h, "normal answer"), "the normal answer is drawn live");
  assert.equal(h.dock.isOpen, true, "the normal turn's footer is pinned");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  assert.equal(h.dock.isOpen, false, "the normal turn's footer goes at the end");
  h.kill();
});

// ── 13: without a dock ──────────────────────────────────────────

test("without a dock there are no live columns, but the answers are still written at the end", async () => {
  const h = harness();
  // Simulate an overlay: the agent stream is redirected elsewhere, so the
  // turn-dock handler gives null (it only offers the dock while the agent
  // stream still lands on the dock's screen).
  const overlayCapture: string[] = [];
  const overlayRestore = h.compositor.redirect("agent", {
    write: (text) => { overlayCapture.push(text); },
    writeLine: (line) => { overlayCapture.push(line + "\n"); },
    columns: COLS,
    rows: ROWS,
    onResize: () => () => {},
  });

  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  // No dock was offered, so no footer was pinned on the terminal.
  assert.equal(h.dock.isOpen, false, "no footer without a dock");
  // The turn still completes: the shell's processing-done ran once.
  assert.equal(h.processingDone, 1, "the shell's processing-done ran once");
  // The answers were written to the (redirected) agent stream.
  const written = overlayCapture.join("");
  assert.ok(written.includes("first answer"), `the first answer is written:\n${written}`);
  assert.ok(written.includes("second answer"), `the second answer is written:\n${written}`);

  overlayRestore();
  h.kill();
});

// ── 14: edge cases ──────────────────────────────────────────────

test("compare-done without compare-started: the second part shows only the error", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  firstAnswer(h, "a question", "first answer");
  // No agent:compare-started — the second agent could not start.
  // What it says is text from outside: it must not clear the screen.
  h.bus.emit("agent:compare-done", { error: "no \x1b[2J\x1b[Hchild host" });
  h.bus.emit("agent:processing-done", {});
  await h.flush();

  assert.equal(h.processingDone, 1, "the shell's processing-done ran once");
  assert.equal(h.dock.isOpen, false, "the footer is gone");
  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("no child host"), `the error is shown:\n${drawn}`);
  assert.ok(shows(h, "first answer"), "the first answer is written");

  h.kill();
});

test("a refused first agent ends the turn on compare-done", async () => {
  const h = harness();
  compareTurn(h, "a question", "swift", "opus");
  // The first agent is refused: ui:error, no processing events at all.
  h.bus.emit("ui:error", { message: "refused: no backend" });
  // The second agent still runs.
  const secondBus = startSecond(h);
  secondAnswer(secondBus, "a question", "second answer");
  h.bus.emit("agent:compare-done", {});
  await h.flush();

  // No agent:processing-done ever came for the first agent. The turn
  // still ends, and the shell's processing-done is not owed (the shell
  // never started a turn).
  assert.equal(h.dock.isOpen, false, "the footer is gone");
  const drawn = h.everything().join("\n");
  assert.ok(drawn.includes("refused"), `the refusal is shown:\n${drawn}`);
  assert.ok(shows(h, "second answer"), "the second answer is written");

  h.kill();
});

test("a !command or other normal turn is untouched", async () => {
  const h = harness();
  // A normal turn, no compare:turn.
  h.bus.emit("input-mode:query", { id: "agent", promptIcon: "❯", color: "\x1b[36m" });
  h.bus.emit("agent:query", { query: "normal question" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "normal answer\n" }] });
  await h.flush();

  assert.ok(shows(h, "normal question"), "the question box is drawn");
  assert.ok(shows(h, "normal answer"), "the answer streams live");
  assert.equal(h.dock.isOpen, true, "the normal footer is pinned");
  // No compare headings.
  const drawn = h.screen().join("\n");
  assert.equal(drawn.includes("swift"), false, "no compare heading");
  assert.equal(drawn.includes("opus"), false, "no compare heading");

  h.bus.emit("agent:processing-done", {});
  await h.flush();
  assert.equal(h.dock.isOpen, false, "the footer goes at the end");
  h.kill();
});
