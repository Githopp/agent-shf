/**
 * The TUI renderer as the shell frontend loads it (registerShellHandlers),
 * with its surfaces replaced by a recording one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-tui-renderer-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { createCore } = await import("../../src/core/index.js");
const { registerShellHandlers } = await import("../../src/shell/index.js");
const { reloadSettings } = await import("../../src/core/settings.js");
type EventBus = import("../../src/core/event-bus.js").EventBus;

function harness(): { bus: EventBus; written: string[]; call(name: string, ...args: unknown[]): any; kill(): void } {
  const core = createCore({});
  const ctx = core.extensionContext({ quit() {} });
  registerShellHandlers(ctx);
  const written: string[] = [];
  const surface = {
    write: (s: string) => { written.push(s); },
    writeLine: (line: string) => { written.push(`${line}\n`); },
    columns: 80,
    rows: 24,
    onResize: () => () => {},
  };
  for (const stream of ["agent", "query", "status"]) ctx.shell!.compositor.setDefault(stream, surface);
  return { bus: ctx.bus, written, call: (name, ...args) => ctx.call(name, ...args), kill: () => core.kill() };
}

/** The title of the query box in `drawn`: the text between ╭ and the first dash run. */
function boxTitle(drawn: string): string {
  const m = /╭\x1b\[0m (.*?) \x1b\[[\d;]*m─/.exec(drawn);
  assert.ok(m, `a query box was drawn:\n${JSON.stringify(drawn.slice(0, 200))}`);
  return m[1]!;
}

/** The SGR colour the query box's corner ╭ is drawn in. */
function boxColour(drawn: string): string {
  const m = /(\x1b\[[\d;]*m)╭/.exec(drawn);
  assert.ok(m, "a query box was drawn");
  return m[1]!;
}

test("the query box repeats the sign of the mode the query came from, in its colour", () => {
  const h = harness();
  // A # mode handed in the query (input-mode:query comes before the backend
  // picks it up and announces it as agent:query).
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "#", color: "\x1b[35m" });
  h.bus.emit("agent:query", { query: "what just happened" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[35m\x1b[1m#\x1b[0m");
  // A message steered into the running turn belongs to the same mode.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "and before that?" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[35m\x1b[1m#\x1b[0m");
  h.bus.emit("agent:processing-done", {});

  // With no mode behind a query (a remote session, a script): the usual ❯.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "from elsewhere" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[36m\x1b[1m❯\x1b[0m");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("the whole turn wears the colour of the key that asked: box, query, spinner, the rules around the answer", () => {
  const h = harness();
  const magenta = "\x1b[35m";
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "#", color: magenta });
  h.bus.emit("agent:query", { query: "what just happened" });
  const drawn = h.written.join("");
  assert.equal(boxColour(drawn), magenta, "the frame");
  assert.ok(drawn.includes(`${magenta}what just happened`), "the query in the box");
  assert.ok(drawn.includes(`\x1b[2m${magenta}──`), "the rule above the answer");
  const spinner: string = h.call("tui:render-spinner", "Thinking", "⠋", "", undefined);
  assert.ok(spinner.startsWith(`${magenta}⠋ Thinking`), "the spinner");
  h.written.length = 0;
  h.bus.emit("agent:processing-done", {});
  assert.ok(h.written.join("").includes(`\x1b[2m${magenta}──`), "the rule under the answer, drawn before the turn is forgotten");

  // The next turn without a mode behind it is back to the accent colour.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "from elsewhere" });
  assert.equal(boxColour(h.written.join("")), "\x1b[36m");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("a mode whose query is refused leaves no sign behind for the next query", () => {
  const h = harness();
  h.bus.emit("input-mode:query", { id: "agent-3f", promptIcon: "?", color: "\x1b[33m" });
  // The mode refuses (no agent:query): start, error, done.
  h.bus.emit("agent:processing-start", {});
  h.bus.emit("agent:error", { message: "refused" });
  h.bus.emit("agent:processing-done", {});

  h.written.length = 0;
  h.bus.emit("agent:query", { query: "from elsewhere" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[36m\x1b[1m❯\x1b[0m");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

// ── Staged commands (suggest_command) ────────────────────────────

type Harness = ReturnType<typeof harness>;

/** One full tool call: started with `rawInput`, then completed. */
function toolCall(
  h: Harness,
  call: { id: string; name: string; title?: string; kind?: string; rawInput?: unknown },
): void {
  h.bus.emit("agent:tool-started", {
    title: call.title ?? call.name,
    name: call.name,
    toolCallId: call.id,
    kind: call.kind ?? "execute",
    rawInput: call.rawInput,
  });
  h.bus.emit("agent:tool-completed", { toolCallId: call.id, exitCode: 0 });
}

/** The lines drawn for a command staged at the prompt. */
function stagedLines(drawn: string): string[] {
  return drawn.split("\n").filter((line) => line.includes("at your prompt:"));
}

test("a staged command reads as a line at your prompt, not as a tool run", () => {
  const h = harness();
  h.bus.emit("agent:query", { query: "list the files here" });
  toolCall(h, { id: "call-1", name: "suggest_command", rawInput: { command: "ls -la" } });

  const drawn = h.written.join("");
  const staged = stagedLines(drawn);
  assert.equal(staged.length, 1, `one staged line was drawn:\n${JSON.stringify(drawn)}`);
  assert.match(staged[0]!, /at your prompt:.*ls -la/);
  assert.doesNotMatch(drawn, /✓/, "no ✓: nothing ran");
  assert.doesNotMatch(drawn, /⎿/, "no ⎿: there is no tool run to continue");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("the same command staged twice in one turn is drawn once", () => {
  const h = harness();
  h.bus.emit("agent:query", { query: "list the files here" });
  toolCall(h, { id: "call-1", name: "suggest_command", rawInput: { command: "ls -la" } });
  assert.equal(stagedLines(h.written.join("")).length, 1);

  toolCall(h, { id: "call-2", name: "suggest_command", rawInput: { command: "ls -la" } });
  const drawn = h.written.join("");
  assert.equal(stagedLines(drawn).length, 1, `still one:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /✓/);
  assert.doesNotMatch(drawn, /⎿/);

  // A different command in the same turn is drawn.
  toolCall(h, { id: "call-3", name: "suggest_command", rawInput: { command: "ls -a" } });
  assert.equal(stagedLines(h.written.join("")).length, 2);
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("an empty staged command draws nothing, and an MCP-prefixed name is staged the same way", () => {
  const h = harness();
  h.bus.emit("agent:query", { query: "reload the shell" });
  toolCall(h, { id: "call-0", name: "suggest_command", rawInput: { command: "" } });
  assert.equal(stagedLines(h.written.join("")).length, 0, "a clear draws nothing");

  toolCall(h, { id: "call-1", name: "mcp__agent-sh__suggest_command", rawInput: { command: "exec zsh" } });
  const staged = stagedLines(h.written.join(""));
  assert.equal(staged.length, 1, "bridges prefix MCP tools with the server's name");
  assert.match(staged[0]!, /at your prompt:.*exec zsh/);
  assert.doesNotMatch(h.written.join(""), /✓/);
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("a tool that really ran still draws its ✓", () => {
  const h = harness();
  h.bus.emit("agent:query", { query: "echo hi" });
  toolCall(h, { id: "call-1", name: "bash", title: "bash", rawInput: { command: "echo hi" } });
  const drawn = h.written.join("");
  assert.match(drawn, /✓/, `the tool ran:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /at your prompt:/);
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

// ── Output modes (clean) ─────────────────────────────────────────

/** Start settings from `mode` on disk; the renderer reads it when it activates. */
function startIn(mode: "clean" | "think" | "normal" | "full"): void {
  writeFileSync(join(TEST_HOME, "settings.json"), JSON.stringify({ outputMode: mode }), "utf8");
  reloadSettings();
}

test("clean draws the query box and the answer, nothing about the tools or the usage", () => {
  startIn("clean");
  const h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  h.bus.emit("agent:thinking-chunk", { text: "let me look at the files" });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "hello from the command\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer" }] });
  h.bus.emit("agent:usage", { prompt_tokens: 1234, completion_tokens: 56 });
  h.bus.emit("agent:response-done", { response: "the answer" });
  h.bus.emit("agent:processing-done", {});

  const drawn = h.written.join("");
  assert.match(drawn, /what changed/, "the query box");
  assert.match(drawn, /the answer/, "the answer");
  assert.doesNotMatch(drawn, /let me look at the files/, `no thinking text:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /bash/, "no tool line");
  assert.doesNotMatch(drawn, /echo hi/, "no tool detail");
  assert.doesNotMatch(drawn, /✓/, "no ✓");
  assert.doesNotMatch(drawn, /hello from the command/, "no tool output");
  assert.doesNotMatch(drawn, /⬆|ctx:/, "no usage line");
  h.kill();
  startIn("normal");
});

test("clean still draws a staged command at your prompt", () => {
  startIn("clean");
  const h = harness();
  h.bus.emit("agent:query", { query: "list the files here" });
  toolCall(h, { id: "call-1", name: "suggest_command", rawInput: { command: "ls -la" } });
  const staged = stagedLines(h.written.join(""));
  assert.equal(staged.length, 1, `one staged line:\n${JSON.stringify(h.written.join(""))}`);
  assert.match(staged[0]!, /at your prompt:.*ls -la/);
  assert.doesNotMatch(h.written.join(""), /✓/);
  h.bus.emit("agent:processing-done", {});
  h.kill();
  startIn("normal");
});

/** What was drawn, without colours or the spinner's carriage returns. */
function plain(drawn: string): string {
  return drawn.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").replace(/\r/g, "");
}

/** A hidden tool call in clean or think: started and done. */
function hiddenTool(h: Harness, id: string): void {
  h.bus.emit("agent:tool-started", { title: "bash", name: "bash", toolCallId: id, kind: "execute", rawInput: { command: "echo hi" } });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: id, chunk: "hello from the command\n" });
  h.bus.emit("agent:tool-output", { toolCallId: id });
  h.bus.emit("agent:tool-completed", { toolCallId: id, exitCode: 0 });
}

test("think draws the query box, the thinking and the answer, nothing about the tools or the usage", () => {
  startIn("think");
  const h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  h.bus.emit("agent:thinking-chunk", { text: "let me look at the files" });
  hiddenTool(h, "call-1");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer" }] });
  h.bus.emit("agent:usage", { prompt_tokens: 1234, completion_tokens: 56 });
  h.bus.emit("agent:response-done", { response: "the answer" });
  h.bus.emit("agent:processing-done", {});

  const drawn = plain(h.written.join(""));
  assert.match(drawn, /what changed/, "the query box");
  assert.match(drawn, /let me look at the files\n *─+\n *the answer/, `the thinking, a rule, the answer:\n${drawn}`);
  assert.doesNotMatch(drawn, /bash|echo hi|✓/, "no tool line");
  assert.doesNotMatch(drawn, /hello from the command/, "no tool output");
  assert.doesNotMatch(drawn, /⬆|ctx:/, "no usage line");
  h.kill();
  startIn("normal");
});

test("after a hidden tool, clean and think start what comes next on a new paragraph", () => {
  startIn("clean");
  let h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "Let me check the config." }] });
  hiddenTool(h, "call-1");
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "The answer." }] });
  h.bus.emit("agent:processing-done", {});
  let drawn = plain(h.written.join(""));
  assert.match(drawn, /Let me check the config\.\n *\n *The answer\./, `clean: two paragraphs:\n${drawn}`);
  h.kill();

  startIn("think");
  h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  hiddenTool(h, "call-1");
  h.bus.emit("agent:thinking-chunk", { text: "first I think" });
  hiddenTool(h, "call-2");
  h.bus.emit("agent:thinking-chunk", { text: "then I think more\n\n" });
  hiddenTool(h, "call-3");
  h.bus.emit("agent:thinking-chunk", { text: "and once more" });
  h.bus.emit("agent:processing-done", {});
  drawn = plain(h.written.join(""));
  assert.match(drawn, /─+\n *first I think\n/, `think: no blank line before the first thought:\n${drawn}`);
  assert.match(drawn, /first I think\n *\n *then I think more\n *\n *and once more/, `think: one blank line between thoughts:\n${drawn}`);
  h.kill();
  startIn("normal");
});

test("leaving think mid-thought ends the thinking under its rule", () => {
  startIn("think");
  const h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  h.bus.emit("agent:thinking-chunk", { text: "half a thought" });
  h.bus.emit("output:mode", { mode: "clean" });
  h.bus.emit("agent:thinking-chunk", { text: " and the rest of it" });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer" }] });
  h.bus.emit("agent:processing-done", {});
  const drawn = plain(h.written.join(""));
  assert.match(drawn, /half a thought\n *─+\n *the answer/, `the rule between:\n${drawn}`);
  assert.doesNotMatch(drawn, /the rest of it/, "clean draws no more thinking");
  h.kill();
  startIn("normal");
});

/** A turn of `ms` with one steered message in the middle; `usage` as ash
 *  reports it, or none, as a bridge. The text drawn, without its colours. */
function timedTurn(t: import("node:test").TestContext, ms: number, usage: boolean): string {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness();
  h.bus.emit("agent:query", { query: "what changed" });
  t.mock.timers.tick(ms / 2);
  h.bus.emit("agent:query", { query: "and why" });
  t.mock.timers.tick(ms / 2);
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer\n" }] });
  if (usage) h.bus.emit("agent:usage", { prompt_tokens: 1234, completion_tokens: 56 });
  h.bus.emit("agent:response-done", { response: "the answer" });
  h.bus.emit("agent:processing-done", {});
  h.kill();
  return h.written.join("").replace(/\x1b\[[\d;?]*[A-Za-z]/g, "");
}

test("what the answer still holds back is drawn above a message steered into the turn, not lost", () => {
  const held = {
    "a table": ["| tool | time |\n| --- | --- |\n| build | 42s |\n", "42s"],
    "a half line": ["the build took 42s", "42s"],
    "an open code block": ["```sh\nnpm run build\n", "npm run build"],
  };
  for (const mode of ["normal", "clean", "focus"] as const) {
    startIn(mode);
    for (const [name, [text, mark]] of Object.entries(held)) {
      const h = harness();
      h.bus.emit("agent:query", { query: "how long is the build" });
      h.bus.emitTransform("agent:response-chunk", { blocks: [{ type: "text", text: text! }] });
      h.bus.emit("agent:query", { query: "and the tests" });
      h.bus.emitTransform("agent:response-chunk", { blocks: [{ type: "text", text: "the tests take 7s\n" }] });
      h.bus.emitTransform("agent:response-done", { response: "" });
      h.bus.emit("agent:processing-done", {});
      h.kill();
      const drawn = h.written.join("").replace(/\x1b\[[\d;?]*[A-Za-z]/g, "");
      const at = (what: string): number => drawn.indexOf(what);
      assert.equal(drawn.split(mark!).length, 2, `${mode}, ${name}: drawn once:\n${drawn}`);
      assert.ok(at(mark!) < at("and the tests"), `${mode}, ${name}: above the new question:\n${drawn}`);
      assert.ok(at("and the tests") < at("the tests take 7s"), `${mode}, ${name}: the next answer below it:\n${drawn}`);
    }
  }
  startIn("normal");
});

test("normal and full end the usage line with the time the whole turn took", (t) => {
  for (const mode of ["normal", "full"] as const) {
    startIn(mode);
    const drawn = timedTurn(t, 12_400, true);
    assert.match(drawn, /ctx: [^\n]* · 12s\n/, `${mode}: the time after the usage:\n${drawn}`);
    t.mock.timers.reset();
  }
  startIn("normal");
});

test("a turn with no usage (a bridge) still ends with its time, on a line of its own", (t) => {
  startIn("normal");
  const drawn = timedTurn(t, 75_000, false);
  assert.match(drawn, /\n *1m 15s\n/, `the time alone:\n${drawn}`);
  assert.doesNotMatch(drawn, /⬆|ctx:/);
});

test("clean draws no time, and a turn under a second draws none either", (t) => {
  startIn("clean");
  assert.doesNotMatch(timedTurn(t, 12_400, true), /12s/, "clean has no time");
  t.mock.timers.reset();
  startIn("normal");
  const quick = timedTurn(t, 400, true);
  assert.match(quick, /ctx: [^\n]*%\)\n/, `the usage line ends as before:\n${quick}`);
});

test("focus with no footer to show the question in draws like clean", () => {
  const h = harness();
  h.bus.emit("output:mode", { mode: "focus" });
  h.bus.emit("agent:query", { query: "what changed" });
  h.bus.emit("agent:thinking-chunk", { text: "let me look at the files" });
  h.bus.emit("agent:tool-started", {
    title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "echo hi" },
  });
  h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: "hello from the command\n" });
  h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
  h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: "the answer" }] });
  h.bus.emit("agent:usage", { prompt_tokens: 1234, completion_tokens: 56 });
  h.bus.emit("agent:response-done", { response: "the answer" });
  h.bus.emit("agent:processing-done", {});

  const drawn = h.written.join("");
  assert.match(drawn, /what changed/, "the query box");
  assert.match(drawn, /the answer/, "the answer");
  assert.doesNotMatch(drawn, /let me look at the files/, `no thinking text:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /bash/, "no tool line");
  assert.doesNotMatch(drawn, /hello from the command/, "no tool output");
  assert.doesNotMatch(drawn, /✓/, "no ✓");
  assert.doesNotMatch(drawn, /⬆|ctx:/, "no usage line");
  h.kill();
});

test("output:mode switches what is drawn from then on", () => {
  const h = harness();
  // normal: the tool's ✓.
  h.bus.emit("agent:query", { query: "echo hi" });
  toolCall(h, { id: "call-1", name: "bash", title: "bash", rawInput: { command: "echo hi" } });
  assert.match(h.written.join(""), /✓/, "normal draws the tool line");
  h.bus.emit("agent:processing-done", {});

  // clean: the same tool draws nothing.
  h.bus.emit("output:mode", { mode: "clean" });
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "again" });
  toolCall(h, { id: "call-2", name: "bash", title: "bash", rawInput: { command: "echo hi" } });
  assert.doesNotMatch(h.written.join(""), /✓|bash/, "clean draws no tool line");
  h.bus.emit("agent:processing-done", {});

  // full: like normal, with the thinking text.
  h.bus.emit("output:mode", { mode: "full" });
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "why" });
  h.bus.emit("agent:thinking-chunk", { text: "because of the rule" });
  h.bus.emit("agent:processing-done", {});
  assert.match(h.written.join(""), /because of the rule/, "full shows the thinking text");
  h.kill();
});

// ── Output modes (full) ──────────────────────────────────────────

/** The drawn text, no colours, each line's indent taken off: what was
 *  wrapped joins back into the text as it was. */
function unwrapped(drawn: string): string {
  return drawn
    .split("\n")
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\s+/, ""))
    .join("");
}

/** A harness in `full`, with a query already asked. */
function fullTurn(): Harness {
  const h = harness();
  h.bus.emit("output:mode", { mode: "full" });
  h.bus.emit("agent:query", { query: "go" });
  return h;
}

test("full draws a command's whole text, wrapped, where normal cuts it", () => {
  const command = `echo ${"y".repeat(195)}`;
  assert.equal(command.length, 200);

  const full = fullTurn();
  toolCall(full, { id: "call-1", name: "bash", title: "bash", rawInput: { command } });
  const drawn = full.written.join("");
  assert.ok(unwrapped(drawn).includes(command), `all 200 characters, across lines:\n${JSON.stringify(drawn)}`);
  assert.ok(drawn.split("\n").length > 2, "the command takes more than the call line");
  full.bus.emit("agent:processing-done", {});
  full.kill();

  const normal = harness();
  normal.bus.emit("agent:query", { query: "go" });
  toolCall(normal, { id: "call-1", name: "bash", title: "bash", rawInput: { command } });
  const cut = normal.written.join("");
  assert.ok(!unwrapped(cut).includes(command), `normal cuts the command:\n${JSON.stringify(cut)}`);
  assert.match(cut, /…/, "cut with an ellipsis");
  normal.bus.emit("agent:processing-done", {});
  normal.kill();
});

test("full draws a tool's arguments as JSON under the call line", () => {
  const full = fullTurn();
  toolCall(full, { id: "call-1", name: "search", kind: "search", rawInput: { path: "a.ts", pattern: "x" } });
  const drawn = full.written.join("");
  assert.match(drawn, /"path": "a\.ts"/, `the arguments as JSON:\n${JSON.stringify(drawn)}`);
  assert.match(drawn, /"pattern": "x"/, "every one of them");
  assert.match(drawn, /\{/, "the object opens");
  full.bus.emit("agent:processing-done", {});
  full.kill();

  const normal = harness();
  normal.bus.emit("agent:query", { query: "go" });
  toolCall(normal, { id: "call-1", name: "search", kind: "search", rawInput: { path: "a.ts", pattern: "x" } });
  assert.doesNotMatch(normal.written.join(""), /"path": "a\.ts"/, "normal keeps its one-line detail");
  normal.bus.emit("agent:processing-done", {});
  normal.kill();
});

test("full draws every line of a tool's output; normal keeps its cap and its hint", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`);
  const long = "z".repeat(120);
  const chunk = `${[...lines, long].join("\n")}\n`;

  const run = (full: boolean, h: Harness): string => {
    if (full) h.bus.emit("output:mode", { mode: "full" });
    h.bus.emit("agent:query", { query: "print them" });
    h.bus.emit("agent:tool-started", {
      title: "bash", name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: "seq 20" },
    });
    h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk });
    h.bus.emit("agent:tool-output", { toolCallId: "call-1" });
    h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });
    h.bus.emit("agent:processing-done", {});
    return h.written.join("");
  };

  const h = harness();
  const drawn = run(true, h);
  for (const line of lines) {
    assert.ok(drawn.includes(line), `${line} is drawn:\n${JSON.stringify(drawn)}`);
  }
  assert.ok(unwrapped(drawn).includes(long), "a long line wraps rather than being cut");
  assert.doesNotMatch(drawn, /more lines/);
  assert.doesNotMatch(drawn, /lines hidden/);
  h.kill();

  const n = harness();
  const capped = run(false, n);
  assert.ok(capped.includes(lines[0]!), "the first lines are drawn");
  assert.ok(!capped.includes(lines[10]!), `normal stops at its cap:\n${JSON.stringify(capped)}`);
  assert.match(capped, /… \d+ more lines/, "and says how many it kept back");
  n.kill();
});

test("full shows every member of a read batch, where normal stops at five", () => {
  const members = Array.from({ length: 8 }, (_, i) => `f${i}.ts`);
  const run = (full: boolean, h: Harness): string => {
    if (full) h.bus.emit("output:mode", { mode: "full" });
    h.bus.emit("agent:query", { query: "read them" });
    h.bus.emit("agent:tool-batch", { groups: [{ kind: "read", tools: members.map(() => ({})) }] });
    for (const [i, file] of members.entries()) {
      h.bus.emit("agent:tool-started", {
        title: "read_file", name: "read_file", toolCallId: `call-${i}`, kind: "read", rawInput: { path: file },
      });
    }
    for (const [i] of members.entries()) {
      h.bus.emit("agent:tool-completed", { toolCallId: `call-${i}`, exitCode: 0, kind: "read" });
    }
    h.bus.emit("agent:tool-batch-complete", {});
    h.bus.emit("agent:processing-done", {});
    return h.written.join("");
  };

  const h = harness();
  const drawn = run(true, h);
  for (const file of members) assert.ok(drawn.includes(file), `${file} is listed:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /\+3 more/);
  h.kill();

  const n = harness();
  const capped = run(false, n);
  assert.ok(capped.includes("f4.ts"), "the first five");
  assert.ok(!capped.includes("f7.ts"), `normal stops at five:\n${JSON.stringify(capped)}`);
  n.kill();
});

// ── Steering: typing while the turn runs ─────────────────────────

test("what you type during a turn shows in the spinner line; what waits for the agent is counted", () => {
  const h = harness();
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "❯", color: "\x1b[35m" });
  h.bus.emit("agent:query", { query: "check X" });
  h.written.length = 0;
  h.bus.emit("input:steer-draft", { text: "also check X", queued: 0 });
  const drawn = h.written.join("");
  assert.ok(drawn.includes("\x1b[35m❯ also check X"), `the draft in the spinner's line:\n${JSON.stringify(drawn)}`);

  // A steer ash queued: one message waits for it.
  h.written.length = 0;
  h.bus.emit("agent:steer-queued", { text: "also check X", depth: 1 });
  assert.match(h.written.join(""), /1 queued/);

  // Cancelled with the message still waiting: it was never sent, and says so.
  h.written.length = 0;
  h.bus.emit("agent:steer-dropped", { texts: ["x"], reason: "aborted" });
  assert.match(h.written.join(""), /not sent \(cancelled\): x/);
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("a turn's tool lines wear the colour of the mode that asked, the warning yellow without one", () => {
  const h = harness();
  const orange = "\x1b[38;5;208m";
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "?", color: orange });
  h.bus.emit("agent:query", { query: "list the files" });
  toolCall(h, { id: "call-1", name: "bash", title: "Bash", kind: "execute", rawInput: { command: "ls -la" } });
  const drawn = h.written.join("");
  assert.ok(drawn.includes(`${orange}▶`), `the call's icon in the mode's colour:\n${JSON.stringify(drawn.slice(-400))}`);
  assert.ok(!drawn.includes("\x1b[33m▶"), "not the palette's yellow");
  h.bus.emit("agent:processing-done", {});

  // No mode behind the turn (a remote session, a script): yellow, as before.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "and again" });
  toolCall(h, { id: "call-2", name: "bash", title: "Bash", kind: "execute", rawInput: { command: "ls" } });
  assert.ok(h.written.join("").includes("\x1b[33m▶"), "the palette's warning yellow");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

// ── Sidequest summaries (agent:quest-summary) ─────────────────────

test("a sidequest summary is printed in full under a dim heading naming the quest that keeps it", () => {
  const h = harness();
  h.bus.emit("agent:quest-summary", {
    questId: "s1",
    targetId: "main",
    text: "The side found that the bus is synchronous.\n\nNext step: document it.",
  });
  const drawn = h.written.join("");
  assert.ok(drawn.includes("summary for main"), `the heading names the target:\n${JSON.stringify(drawn)}`);
  assert.match(drawn, /\x1b\[2m[^\n]*summary for main/, "the heading is dim");
  assert.ok(drawn.includes("The side found that the bus is synchronous."), "the summary in full");
  assert.ok(drawn.includes("Next step: document it."), "every paragraph of it");
  h.kill();
});

test("the summary's heading names a sidequest target by its first prompt", () => {
  const h = harness();
  h.bus.onPipe("agent:get-quests", (acc) => ({
    ...acc,
    quests: [
      { id: "main", parentId: null, forkPromptId: null, prompts: [], active: false },
      { id: "s1", parentId: "main", forkPromptId: "p1", prompts: [{ id: "a1", text: "why is the bus synchronous?" }], active: true },
    ],
  }));
  h.bus.emit("agent:quest-summary", { questId: "s2", targetId: "s1", text: "What the nested side found." });
  const drawn = h.written.join("");
  assert.ok(
    drawn.includes("summary for why is the bus synchronous?"),
    `the target named by its first prompt:\n${JSON.stringify(drawn)}`,
  );
  assert.ok(drawn.includes("What the nested side found."));
  h.kill();
});

// ── Resumed conversations (agent:conversation-resumed) ──────────────

test("a resumed conversation prints where you stand: a dim heading, the last prompt, the last answer", () => {
  const h = harness();
  h.bus.emit("agent:conversation-resumed", {
    id: "c1",
    firstPrompt: "fix the failing build",
    prompts: 3,
    sidequests: 1,
    lastPrompt: "and now the parser?",
    lastAnswer: "The parser now **handles** nested blocks.\n\nNext step: tests.",
  });
  const drawn = h.written.join("");
  assert.ok(
    drawn.includes("resumed: fix the failing build · 3 prompts · 1 sidequest"),
    `the heading names the conversation and its counts:\n${JSON.stringify(drawn)}`,
  );
  assert.match(drawn, /\x1b\[2m[^\n]*resumed: fix the failing build/, "the heading is dim");
  assert.ok(drawn.includes("❯ and now the parser?"), "the last prompt");
  assert.match(drawn, /\x1b\[2m[^\n]*❯ and now the parser\?/, "the last prompt is dim");
  assert.ok(drawn.includes("The parser now"), "the last answer, rendered as markdown");
  assert.ok(!drawn.includes("**"), "the markdown is rendered, not shown raw");
  assert.ok(drawn.includes("Next step: tests."), "every paragraph of the answer");
  h.kill();
});

/** What `drawn` still makes the terminal do, colours and the spinner's own
 *  "clear to the end of the line" aside. */
const leftoverControls = (drawn: string): string[] =>
  drawn.replace(/\x1b\[[\d;:]*m|\r?\x1b\[2?K|\r(?=  )/g, "").match(/[\x00-\x08\x0b-\x1f\x7f-\x9f][^\n]{0,12}/g) ?? [];

for (const mode of ["normal", "full"]) {
  test(`text from outside does not act on the terminal, wherever the turn draws it (${mode})`, () => {
    const h = harness();
    const clipboard = "\x1b]52;c;aGVsbG8=\x07";
    const hostile = `${clipboard}\x1b[2J\x1b[H\u009b`;
    if (mode === "full") h.bus.emit("output:mode", { mode: "full" });
    h.bus.emit("agent:query", { query: "show the file" });

    // The output of a command, one sequence cut in two by the chunks.
    h.bus.emit("agent:tool-started", {
      title: `bash${hostile}`, name: "bash", toolCallId: "call-1", kind: "execute", rawInput: { command: `cat ${hostile}notes.txt` },
    });
    const chunk = `\x1b[32mgreen\x1b[0m ${hostile}line\n10%\r${"\x1b[K"}100%\ncol1\tcol2\n`;
    h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: chunk.slice(0, 20) });
    h.bus.emit("agent:tool-output-chunk", { toolCallId: "call-1", chunk: chunk.slice(20) });
    h.bus.emit("agent:tool-completed", { toolCallId: "call-1", exitCode: 0 });

    // A result with a body (grep, ls), and a summary behind the ✓.
    h.bus.emit("agent:tool-started", { title: "grep", name: "grep", toolCallId: "call-2", kind: "other", rawInput: { pattern: "x" } });
    h.bus.emit("agent:tool-completed", {
      toolCallId: "call-2", exitCode: 0,
      resultDisplay: { summary: `1 match${hostile}`, body: { kind: "lines", lines: [`notes.txt:1: ${hostile}found`] } },
    });

    // The answer itself, and an error.
    h.bus.emit("agent:response-chunk", { blocks: [
      { type: "text", text: `The file says ${hostile}hello\n` },
      { type: "code-block", language: "", code: `echo ${hostile}code` },
    ] });
    h.bus.emit("agent:processing-done", {});
    h.bus.emit("ui:error", { message: `the server said ${hostile}no` });

    const drawn = h.written.join("");
    h.kill();
    assert.deepEqual(leftoverControls(drawn), []);
    assert.ok(drawn.includes("\x1b[32mgreen\x1b[0m line"), `colours stay:\n${JSON.stringify(drawn)}`);
    assert.ok(drawn.includes("  100%") && !drawn.includes("10%"), "of a progress bar the last state");
    assert.ok(drawn.includes("col1\tcol2"), "tabs keep the columns apart");
    for (const text of ["notes.txt", "found", "1 match", "hello", "code", "no"]) assert.ok(drawn.includes(text), text);
  });
}

test("a resumed conversation with no last prompt or answer prints the heading only, singular counts", () => {
  const h = harness();
  h.bus.emit("agent:conversation-resumed", { id: "c2", firstPrompt: "q", prompts: 1, sidequests: 0 });
  const drawn = h.written.join("");
  assert.ok(drawn.includes("resumed: q · 1 prompt"), `singular, no sidequests:\n${JSON.stringify(drawn)}`);
  assert.doesNotMatch(drawn, /sidequest|❯/, "no counts and no last prompt line");
  h.kill();
});
