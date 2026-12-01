import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-input-handler-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { InputHandler } = await import("../../src/shell/input-handler.js");
const { TuiInputView } = await import("../../src/shell/tui-input-view.js");
const { EventBus } = await import("../../src/core/event-bus.js");
const HISTORY_FILE = join(TEST_HOME, "input-history");

interface Harness {
  handler: InstanceType<typeof InputHandler>;
  bus: InstanceType<typeof EventBus>;
  submitted: string[];
  commands: { name: string; args: string }[];
  ptyWrites: string[];
}

function makeHarness(): Harness {
  const bus = new EventBus();
  const handlerMap = new Map<string, (...a: unknown[]) => unknown>();
  const ptyWrites: string[] = [];
  const surface = {
    write: () => {},
    writeLine: () => {},
    columns: 80,
    rows: 24,
    onResize: () => () => {},
  };
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => false,
      getCwd: () => "/tmp",
      isAgentActive: () => false,
      writeToPty: (data: string) => { ptyWrites.push(data); },
      onCommandEntered: () => {},
      redrawPrompt: () => {},
      freshPrompt: () => {},
    },
    bus,
    handlers: {
      define: (name, fn) => { handlerMap.set(name, fn); },
      call: (name, ...a) => handlerMap.get(name)?.(...a),
    },
    onShowAgentInfo: () => ({ info: "" }),
    view: new TuiInputView(surface),
  });

  const submitted: string[] = [];
  const commands: { name: string; args: string }[] = [];
  bus.on("agent:submit", (e) => submitted.push(e.query));
  bus.on("command:execute", (e) => commands.push(e));
  bus.emit("input-mode:register", {
    id: "agent",
    trigger: ">",
    label: "agent",
    promptIcon: "❯",
    indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query }); },
    returnToSelf: true,
  });
  return { handler, bus, submitted, commands, ptyWrites };
}

test.afterEach(() => {
  try { rmSync(HISTORY_FILE); } catch { /* noop */ }
});

test("multi-line bracketed paste submits resolved content", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("bracketed paste with \\r separators (xterm convention) keeps line breaks", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\rline two\rline three\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two\nline three"]);
});

test("bracketed paste with \\r\\n separators keeps line breaks", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\r\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("\\r\\n pair split across stdin chunks collapses to one newline", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\r");
  h.handler.handleInput("\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("multi-line paste starting with / goes to the agent, not command dispatch", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~/usr/bin/env node\nsecond line\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.submitted, ["/usr/bin/env node\nsecond line"]);
});

test("single-line slash query still dispatches as a command", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "/model gpt-test") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/model", args: "gpt-test" }]);
  assert.deepEqual(h.submitted, []);
});

test("multi-line history entries survive save/load round-trip", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~with \\backslash\nand second line\x1b[201~");
  h.handler.handleInput("\r");

  const onDisk = readFileSync(HISTORY_FILE, "utf-8");
  assert.equal(onDisk, "with \\\\backslash\\nand second line\n");

  const h2 = makeHarness();
  h2.handler.handleInput(">");
  h2.handler.handleInput("\x1b[A"); // arrow-up: recall most recent entry
  h2.handler.handleInput("\r");
  assert.deepEqual(h2.submitted, ["with \\backslash\nand second line"]);
});

test("legacy unescaped history lines load as-is", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "plain old entry") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  assert.equal(readFileSync(HISTORY_FILE, "utf-8"), "plain old entry\n");

  const h2 = makeHarness();
  h2.handler.handleInput(">");
  h2.handler.handleInput("\x1b[A");
  h2.handler.handleInput("\r");
  assert.deepEqual(h2.submitted, ["plain old entry"]);
});

test("entering an agent mode erases the mirrored trigger from the shell line", () => {
  // The raw path mirrors every keystroke to the pty, so '>' lands in the
  // shell's command line before mode detection. Without an erase, a later
  // newline makes fish execute it (phantom commands: bare '>' = parse
  // error, '#' = silent comment, "'x'" = builtin test with exit 1).
  const h = makeHarness();
  h.handler.handleInput(">");
  assert.ok(h.ptyWrites.includes("\x15"), "Ctrl-U must be sent to clear the shell's line");
});

test("a full agent-mode exchange leaves no unexecuted text in the pty", () => {
  // Whatever bytes reach the pty during a mode session, the LAST one must be
  // a submit (CR) or a line erase (Ctrl-U): an unterminated token like a
  // bare quote would otherwise sit on fish's line and run as garbage when
  // the next real command's Enter arrives.
  const h = makeHarness();
  h.handler.handleInput(">");            // enter mode (mirrored '>' must be erased)
  for (const ch of "hello") h.handler.handleInput(ch);
  h.handler.handleInput("\r");           // submit to the agent, not the shell
  assert.deepEqual(h.submitted, ["hello"]);
  const last = h.ptyWrites.at(-1);
  assert.ok(last === "\r" || last === "\n" || last === "\x15",
    `last pty write must terminate or clear the shell line, got ${JSON.stringify(last)}`);
});

test("in a mode with a selector, ↑/↓ cycle it and Ctrl-P/Ctrl-N browse history", () => {
  const h = makeHarness();
  const picks = ["opus", "qwen", "deepseek"];
  let index = 0;
  const arrows: number[] = [];
  h.bus.emit("input-mode:register", {
    id: "sel",
    trigger: "?",
    label: "sel",
    promptIcon: "?",
    indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query: `${picks[index]}:${query}` }); },
    returnToSelf: false,
    onArrow(delta) { arrows.push(delta); index = (index + delta + picks.length) % picks.length; return true; },
    promptInfo: () => picks[index],
  });

  // Seed history through a normal submit.
  h.handler.handleInput("?");
  for (const ch of "earlier") h.handler.handleInput(ch);
  h.handler.handleInput("\r");

  h.handler.handleInput("?");
  h.handler.handleInput("\x1b[B"); // ↓ → qwen
  h.handler.handleInput("\x1b[B"); // ↓ → deepseek
  h.handler.handleInput("\x1b[A"); // ↑ → qwen
  assert.deepEqual(arrows, [1, 1, -1]);
  h.handler.handleInput("\x10");   // Ctrl-P → "earlier" from history
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["opus:earlier", "qwen:earlier"]);
});

test("a mode without a selector keeps ↑ for history", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "first") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["first", "first"]);
});

test("the prompt shows the mode's promptInfo in place of the backend info", () => {
  const writes: string[] = [];
  const bus = new EventBus();
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => false, getCwd: () => "/tmp", isAgentActive: () => false,
      writeToPty: () => {}, onCommandEntered: () => {}, redrawPrompt: () => {}, freshPrompt: () => {},
    },
    bus,
    handlers: { define: () => {}, call: () => undefined },
    onShowAgentInfo: () => ({ info: "ash (m1)" }),
    view: new TuiInputView({ write: (d: string) => { writes.push(d); }, writeLine: () => {}, columns: 80, rows: 24, onResize: () => () => {} }),
  });
  bus.emit("input-mode:register", {
    id: "sel", trigger: "?", label: "sel", promptIcon: "?", indicator: "●",
    onSubmit() {}, returnToSelf: false, promptInfo: () => "claude opus ↕",
  });
  handler.handleInput("?");
  const drawn = writes.join("");
  assert.match(drawn, /claude opus ↕/);
  assert.doesNotMatch(drawn, /ash \(m1\)/);
});

/** A /pick command whose argument has three choices, "b" being current. */
function withPickChoices(h: Harness): void {
  h.bus.onPipe("autocomplete:request", (p) => {
    if (p.command !== "/pick") return p;
    const partial = p.commandArgs ?? "";
    const items = ["a", "b", "c"]
      .filter((v) => v.includes(partial))
      .map((v) => ({ name: `/pick ${v}`, description: "", active: v === "b" }));
    return { ...p, items: [...p.items, ...items] };
  });
}

test("a bare command with choices opens them as a menu on the current one; enter runs the pick", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [], "the menu opens instead of running");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "b" }]);
});

test("arrows move through the command menu", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "c" }]);
});

test("typing filters the command menu", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("a");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "a" }]);
});

test("esc closes the command menu without running anything", async () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("\x1b");
  await new Promise((r) => setTimeout(r, 80)); // lone ESC resolves after the escape timeout
  assert.deepEqual(h.commands, []);
  // The menu's "/pick " is gone: typing starts a fresh query.
  h.handler.handleInput("hello");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hello"]);
});

test("a bare command without choices still runs at once", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/help");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/help", args: "" }]);
});
