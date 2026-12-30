import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../../src/core/event-bus.js";
import { OutputParser } from "../../src/shell/output-parser.js";

const OWN = "deadbeef";
const FOREIGN = "cafebabe";

function makeParser(): { parser: OutputParser; bus: EventBus; events: Array<{ name: string; payload: unknown }> } {
  const bus = new EventBus();
  const events: Array<{ name: string; payload: unknown }> = [];
  bus.onAny((name, payload) => events.push({ name, payload }));
  const parser = new OutputParser(bus, "/start/cwd", OWN);
  return { parser, bus, events };
}

function osc(num: number, tag: string, body: string): string {
  return `\x1b]${num};id=${tag};${body}\x07`;
}

test("OSC 7 with a new path updates cwd and emits shell:cwd-change", () => {
  const { parser, events } = makeParser();
  parser.processData("\x1b]7;file://host/new/path\x07");
  assert.equal(parser.getCwd(), "/new/path");
  const cwd = events.find((e) => e.name === "shell:cwd-change");
  assert.deepEqual(cwd?.payload, { cwd: "/new/path" });
});

test("OSC 7 with the same path does not re-emit shell:cwd-change", () => {
  const { parser, events } = makeParser();
  parser.processData("\x1b]7;file://host/start/cwd\x07");
  assert.equal(events.filter((e) => e.name === "shell:cwd-change").length, 0);
});

test("OSC 7 decodes percent-encoded paths", () => {
  const { parser, events } = makeParser();
  parser.processData("\x1b]7;file://host/has%20space/dir\x07");
  assert.equal(parser.getCwd(), "/has space/dir");
  const cwd = events.find((e) => e.name === "shell:cwd-change");
  assert.deepEqual(cwd?.payload, { cwd: "/has space/dir" });
});

test("OSC 7 with a path that is not percent-encoded is taken literally, and does not throw", () => {
  const { parser } = makeParser();
  parser.processData("\x1b]7;file://host/work/100%\x07");
  assert.equal(parser.getCwd(), "/work/100%");
  parser.processData("\x1b]7;file://host/work/50% done\x07");
  assert.equal(parser.getCwd(), "/work/50% done");
});

test("OSC 9997 with own tag emits shell:command-start with the carried command text", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9997, OWN, "ls -la"));
  const start = events.find((e) => e.name === "shell:command-start");
  assert.deepEqual(start?.payload, { command: "ls -la", cwd: "/start/cwd" });
});

test("OSC 9997 with own tag flips foreground-busy true exactly once", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9997, OWN, "ls"));
  parser.processData(osc(9997, OWN, "pwd"));
  const busy = events.filter((e) => e.name === "shell:foreground-busy");
  assert.equal(busy.length, 1);
  assert.deepEqual(busy[0]?.payload, { busy: true });
});

test("OSC 9997 with a foreign tag does not fire command-start or foreground-busy", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9997, FOREIGN, "nested-ls"));
  assert.equal(events.filter((e) => e.name === "shell:command-start").length, 0);
  assert.equal(events.filter((e) => e.name === "shell:foreground-busy").length, 0);
});

test("OSC 9997 is stripped from the captured output buffer so it never reaches command-done", () => {
  const { parser, events } = makeParser();
  parser.processData(`prefix${osc(9997, OWN, "ls")}body${osc(9999, OWN, "PROMPT")}`);
  const done = events.find((e) => e.name === "shell:command-done") as { payload: { output: string } } | undefined;
  assert.ok(done);
  assert.equal(done!.payload.output.includes("\x1b]"), false);
});

test("OSC 9999 with own tag fires shell:command-done with stripped output and clears foreground-busy", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9997, OWN, "echo hello"));
  parser.processData("hello\n");
  parser.processData(osc(9999, OWN, "PROMPT"));

  const done = events.find((e) => e.name === "shell:command-done") as
    | { payload: { command: string; output: string; cwd: string; exitCode: number | null } }
    | undefined;
  assert.ok(done);
  assert.equal(done!.payload.command, "echo hello");
  assert.equal(done!.payload.output, "hello");
  assert.equal(done!.payload.cwd, "/start/cwd");
  assert.equal(done!.payload.exitCode, null);

  const busyEvents = events.filter((e) => e.name === "shell:foreground-busy");
  assert.equal((busyEvents.at(-1)?.payload as { busy: boolean }).busy, false);
});

test("OSC 9999 with a foreign tag does not fire command-done and keeps capturing into the buffer", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9997, OWN, "real-cmd"));
  parser.processData(`some-output${osc(9999, FOREIGN, "PROMPT")}more-output`);
  parser.processData(osc(9999, OWN, "PROMPT"));

  const dones = events.filter((e) => e.name === "shell:command-done");
  assert.equal(dones.length, 1, "exactly one command-done — from the own-tag prompt");
  const payload = dones[0]!.payload as { output: string; command: string };
  assert.equal(payload.command, "real-cmd");
  assert.ok(payload.output.includes("more-output"));
});

test("OSC 9999 without a prior command does not emit command-done", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9999, OWN, "PROMPT"));
  assert.equal(events.filter((e) => e.name === "shell:command-done").length, 0);
});

test("OSC 9998 with own tag flips isPromptReady() to true", () => {
  const { parser } = makeParser();
  assert.equal(parser.isPromptReady(), false);
  parser.processData(osc(9998, OWN, "READY"));
  assert.equal(parser.isPromptReady(), true);
});

test("OSC 9998 with a foreign tag does NOT flip isPromptReady()", () => {
  const { parser } = makeParser();
  parser.processData(osc(9998, FOREIGN, "READY"));
  assert.equal(parser.isPromptReady(), false);
});

test("OSC 9999 (own tag) resets promptReady — a new command is starting", () => {
  const { parser } = makeParser();
  parser.processData(osc(9998, OWN, "READY"));
  assert.equal(parser.isPromptReady(), true);
  parser.processData(osc(9999, OWN, "PROMPT"));
  assert.equal(parser.isPromptReady(), false);
});

test("onCommandEntered emits shell:command-start and flips foreground-busy true", () => {
  const { parser, events } = makeParser();
  parser.onCommandEntered("vim file", "/work");
  const start = events.find((e) => e.name === "shell:command-start");
  assert.deepEqual(start?.payload, { command: "vim file", cwd: "/work" });
  const busy = events.find((e) => e.name === "shell:foreground-busy");
  assert.deepEqual(busy?.payload, { busy: true });
});

test("output capture is capped — a runaway program does not grow the buffer unboundedly", () => {
  const { parser, events } = makeParser();
  parser.onCommandEntered("noisy", "/work");
  const big = "x".repeat(200 * 1024);
  parser.processData(big);
  parser.processData(osc(9999, OWN, "PROMPT"));
  const done = events.find((e) => e.name === "shell:command-done") as
    | { payload: { output: string } }
    | undefined;
  assert.ok(done);
  assert.ok(done!.payload.output.length <= 128 * 1024);
});

test("cleanOutput hook runs before stripAnsi so the strategy can match SGR-wrapped artifacts", () => {
  const bus = new EventBus();
  const events: Array<{ name: string; payload: unknown }> = [];
  bus.onAny((name, payload) => events.push({ name, payload }));
  const parser = new OutputParser(bus, "/start/cwd", OWN, {
    cleanOutput: (raw) => raw.replace(/<<<artifact>>>/g, ""),
  });
  parser.onCommandEntered("noop", "/work");
  parser.processData("body<<<artifact>>>more");
  parser.processData(osc(9999, OWN, "PROMPT"));
  const done = events.find((e) => e.name === "shell:command-done") as
    | { payload: { output: string } }
    | undefined;
  assert.equal(done?.payload.output, "bodymore");
});

test("Ctrl-C after an Enter that started nothing (fish pager pick, open quote) makes the shell idle again", () => {
  const { parser, events } = makeParser();
  parser.onCommandEntered("ech", "/start/cwd");
  assert.equal(parser.isForegroundBusy(), true);
  parser.onLineCancelled();
  assert.equal(parser.isForegroundBusy(), false);
  parser.processData(osc(9999, OWN, "PROMPT"));
  assert.equal(events.filter((e) => e.name === "shell:command-done").length, 0, "no phantom command recorded");
});

test("Ctrl-C during a command the shell reported (preexec) keeps it busy until the prompt", () => {
  const { parser } = makeParser();
  parser.onCommandEntered("sleep 10", "/start/cwd");
  parser.processData(osc(9997, OWN, "sleep 10"));
  parser.onLineCancelled();
  assert.equal(parser.isForegroundBusy(), true);
  parser.processData(osc(9999, OWN, "PROMPT"));
  assert.equal(parser.isForegroundBusy(), false);
  // The next Enter starts over: without a preexec, Ctrl-C frees it again.
  parser.onCommandEntered("echo \"open", "/start/cwd");
  parser.onLineCancelled();
  assert.equal(parser.isForegroundBusy(), false);
});

test("the prompt marker's exit status reaches shell:command-done; without one it is null", () => {
  const { parser, events } = makeParser();
  const done = () => events.filter((e) => e.name === "shell:command-done")
    .map((e) => (e.payload as { command: string; exitCode: number | null }));

  parser.processData(osc(9997, OWN, "false"));
  parser.processData(osc(9999, OWN, "PROMPT;1"));
  parser.processData(osc(9997, OWN, "make"));
  parser.processData("built\r\n" + osc(9999, OWN, "PROMPT;0"));
  parser.processData(osc(9997, OWN, "old"));
  parser.processData(osc(9999, OWN, "PROMPT"));        // a shell hook from before exit codes

  assert.deepEqual(done().map((d) => [d.command, d.exitCode]), [["false", 1], ["make", 0], ["old", null]]);
});

test("the shell's own READY marker emits shell:prompt-ready; a foreign one does not", () => {
  const { parser, events } = makeParser();
  parser.processData(osc(9998, FOREIGN, "READY"));
  assert.equal(events.filter((e) => e.name === "shell:prompt-ready").length, 0);
  parser.processData(osc(9998, OWN, "READY"));
  assert.equal(events.filter((e) => e.name === "shell:prompt-ready").length, 1);
});
