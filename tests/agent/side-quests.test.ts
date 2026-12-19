import test from "node:test";
import assert from "node:assert/strict";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import type { ToolDefinition } from "../../src/agent/types.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";

type Reply = string | Error | { content: string; hold?: Promise<void>; toolCalls?: any[]; holdAfterFirstChunk?: Promise<void> };

function harness(respond?: (request: any) => Reply, options: { forkThrows?: Error } = {}) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  handlers.define("cwd", () => process.cwd());
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("query-context:build", () => "");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off" }) }));
  // One scripted client for main and the sides: it has no fork(), so the
  // child hosts share it — requests from both land in `requests`. With
  // forkThrows the fork fails, so a side's child host cannot be created.
  const llmClient = {
    model: "fake-model",
    ...(options.forkThrows ? { fork: () => { throw options.forkThrows; } } : {}),
    async stream(request: any) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const reply = respond ? respond(request) : "answer";
      if (reply instanceof Error) throw reply;
      const content = typeof reply === "string" ? reply : reply.content;
      const hold = typeof reply === "string" ? undefined : reply.hold;
      const toolCalls = typeof reply === "string" ? undefined : reply.toolCalls;
      const holdAfter = typeof reply === "string" ? undefined : reply.holdAfterFirstChunk;
      return (async function* () {
        if (hold) await hold;
        yield { choices: [{ delta: { content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }] };
        if (holdAfter) await holdAfter;
        yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      })();
    },
  } as unknown as LlmClient;
  const loop = new AgentLoop({ handlers, bus, llmClient, ambientContext: false });
  loop.wire();
  return { loop, bus, requests };
}

const lastUser = (request: any): string => {
  const users = request.messages.filter((m: any) => m.role === "user");
  return String(users.at(-1)?.content ?? "");
};

const userTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));

const assistantTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "assistant").map((m: any) => String(m.content));

const toolNames = (request: any): string[] =>
  (request.tools ?? []).map((t: any) => t.function.name);

const quests = (bus: EventBus) => bus.emitPipe("agent:get-quests", { quests: [] }).quests;
const prompts = (bus: EventBus) => bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
const activeId = (bus: EventBus) => quests(bus).find((q) => q.active)!.id;

interface SideEvents {
  started: Array<{ id: string; bus: EventBus; text: string; requestId?: string }>;
  done: Array<{ id: string; error?: string }>;
  failed: Array<{ requestId?: string; error: string }>;
}

function sideEvents(bus: EventBus): SideEvents {
  const started: SideEvents["started"] = [];
  const done: SideEvents["done"] = [];
  const failed: SideEvents["failed"] = [];
  bus.on("agent:side-started", (e) => started.push(e));
  bus.on("agent:side-done", (e) => done.push(e));
  bus.on("agent:side-start-failed", (e) => failed.push(e));
  return { started, done, failed };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startSide(
  bus: EventBus,
  events: SideEvents,
  text: string,
  requestId?: string,
): Promise<{ id: string; bus: EventBus; text: string; requestId?: string }> {
  const before = events.started.length;
  bus.emit("agent:side-start", { text, ...(requestId ? { requestId } : {}) });
  await until(() => events.started.length > before, "agent:side-started");
  return events.started.at(-1)!;
}

async function waitDone(events: SideEvents, count: number): Promise<void> {
  await until(() => events.done.length >= count, `agent:side-done #${count}`);
}

test("a side started while main is idle joins the tree, runs, and leaves main unchanged", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side question", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const mainPrompts = prompts(bus);
  assert.deepEqual(mainPrompts.map((p) => p.text), ["main question"]);

  const { id, bus: childBus } = await startSide(bus, events, "side question");
  assert.notEqual(childBus, bus, "the side runs on its own bus");
  // Running while it answers, and a quest of main, not the active one.
  await until(() => quests(bus).some((q) => q.id === id && q.running === true), "the side marked running");
  const tree = quests(bus);
  assert.equal(tree.length, 2);
  const side = tree.find((q) => q.id === id)!;
  assert.equal(side.parentId, "main");
  assert.equal(side.forkPromptId, mainPrompts[0]!.id, "forked at main's last finished prompt");
  assert.equal(side.active, false);
  assert.equal(activeId(bus), "main");

  gate.resolve();
  await waitDone(events, 1);
  assert.equal(events.done[0]!.id, id);
  assert.equal(events.done[0]!.error, undefined, "a clean finish carries no error");

  // Its prompt is listed, and it is no longer running.
  const done = quests(bus).find((q) => q.id === id)!;
  assert.equal(done.running, undefined);
  assert.deepEqual(done.prompts.map((p) => p.text), ["side question"]);

  // The side's request: main's system prompt (plus the read-only section),
  // the fork history, its question.
  const sideRequest = requests.find((r) => lastUser(r) === "side question")!;
  const mainRequest = requests.find((r) => lastUser(r) === "main question")!;
  assert.equal(sideRequest.messages[0].role, "system");
  assert.ok(
    String(sideRequest.messages[0].content).startsWith(String(mainRequest.messages[0].content)),
    "the system prompt main uses",
  );
  assert.match(String(sideRequest.messages[0].content), /# Read-only mode/);
  assert.deepEqual(userTexts(sideRequest), ["main question", "side question"]);
  assert.equal(sideRequest.model, "fake-model", "the same model main's queries use");

  // Main is unchanged.
  assert.deepEqual(prompts(bus).map((p) => p.text), ["main question"]);
  assert.equal(loop.snapshot().messages.length, 2);
  await loop.dispose();
});

test("a side started while main is answering forks at the last finished prompt", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request) => {
    const text = lastUser(request);
    if (text === "second") return { content: "answer: second", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("first", {});
  const p1 = prompts(bus)[0]!;

  const mainRun = loop.run("second", {});
  await until(() => requests.some((r) => lastUser(r) === "second"), "main's running turn");

  const { id } = await startSide(bus, events, "side question");
  await waitDone(events, 1);

  // The running turn is not part of the side: it forked at first's answer.
  const sideRequest = requests.find((r) => lastUser(r) === "side question")!;
  assert.deepEqual(userTexts(sideRequest), ["first", "side question"]);
  const side = quests(bus).find((q) => q.id === id)!;
  assert.equal(side.parentId, "main");
  assert.equal(side.forkPromptId, p1.id);

  // Main's turn is unaffected, and both finish.
  const mainRequest = requests.find((r) => lastUser(r) === "second")!;
  assert.deepEqual(userTexts(mainRequest), ["first", "second"]);
  gate.resolve();
  await mainRun;
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first", "second"]);
  assert.deepEqual(quests(bus).find((q) => q.id === id)!.prompts.map((p) => p.text), ["side question"]);
  await loop.dispose();
});

test("a side started before anything finished starts empty", async () => {
  const { loop, bus, requests } = harness((request) => `answer: ${lastUser(request)}`);
  const events = sideEvents(bus);
  const { id } = await startSide(bus, events, "side question");
  await waitDone(events, 1);
  const side = quests(bus).find((q) => q.id === id)!;
  assert.equal(side.forkPromptId, null);
  assert.equal(side.parentId, "main");
  const sideRequest = requests.find((r) => lastUser(r) === "side question")!;
  assert.deepEqual(userTexts(sideRequest), ["side question"], "no history but its own question");
  await loop.dispose();
});

test("agent:side-started carries the child host's bus, which emits the side's response events", async () => {
  const { loop, bus } = harness((request) => `answer: ${lastUser(request)}`);
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const seen: string[] = [];
  bus.on("agent:side-started", ({ bus: childBus }) => {
    childBus.on("agent:processing-start", () => seen.push("start"));
    childBus.on("agent:response-done", ({ response }) => seen.push(response));
  });
  await startSide(bus, events, "side question");
  await waitDone(events, 1);
  assert.deepEqual(seen, ["start", "answer: side question"]);
  await loop.dispose();
});

test("agent:side-started carries the question as text and echoes the start's requestId", async () => {
  const { loop, bus } = harness((request) => `answer: ${lastUser(request)}`);
  const events = sideEvents(bus);
  await loop.run("main question", {});
  // At side-started the question is not yet in the side's prompts — that is
  // why the event carries it as text.
  let promptsAtStarted: string[] = [];
  bus.on("agent:side-started", ({ id }) => {
    promptsAtStarted = quests(bus).find((q) => q.id === id)!.prompts.map((p) => p.text);
  });

  const started = await startSide(bus, events, "side question", "req-1");
  assert.equal(started.text, "side question", "the question rides on the event");
  assert.equal(started.requestId, "req-1", "the start's requestId is echoed");
  assert.ok(!promptsAtStarted.includes("side question"), "not yet in the quest's prompts when side-started fires");

  const second = await startSide(bus, events, "another question");
  assert.equal(second.text, "another question");
  assert.equal(second.requestId, undefined, "a start without a requestId echoes none");
  await waitDone(events, 2);
  await loop.dispose();
});

test("a side that cannot start emits agent:side-start-failed with the requestId", async () => {
  const { loop, bus } = harness(undefined, { forkThrows: new Error("no child host") });
  const events = sideEvents(bus);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  await loop.run("main question", {});

  bus.emit("agent:side-start", { text: "side question", requestId: "req-1" });
  await until(() => events.failed.length > 0, "agent:side-start-failed");
  assert.equal(events.failed[0]!.requestId, "req-1", "the start's requestId is echoed");
  assert.match(events.failed[0]!.error, /Side quest failed: no child host/);
  assert.deepEqual(errors, [], "no ui:error — the panel waiting on the requestId shows it");
  assert.equal(events.started.length, 0, "no side started");
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"], "the failed start's quest is dropped");

  // Without a requestId no panel can claim the failure: the ui:error stays.
  bus.emit("agent:side-start", { text: "side question" });
  await until(() => events.failed.length > 1, "the second agent:side-start-failed");
  assert.equal(events.failed[1]!.requestId, undefined);
  await until(() => errors.length > 0, "the ui:error");
  assert.match(errors[0]!, /Side quest failed: no child host/);
  await loop.dispose();
});

test("a follow-up via agent:side-ask continues the side's history", async () => {
  const { loop, bus, requests } = harness((request) => `answer: ${lastUser(request)}`);
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await waitDone(events, 1);

  bus.emit("agent:side-ask", { id, text: "follow up" });
  await waitDone(events, 2);
  assert.equal(events.done[1]!.error, undefined);

  const followRequest = requests.find((r) => lastUser(r) === "follow up")!;
  assert.deepEqual(userTexts(followRequest), ["main question", "side question", "follow up"]);
  assert.deepEqual(assistantTexts(followRequest), ["answer: main question", "answer: side question"]);
  assert.deepEqual(
    quests(bus).find((q) => q.id === id)!.prompts.map((p) => p.text),
    ["side question", "follow up"],
    "the tree lists the side's own prompts",
  );
  await loop.dispose();
});

test("agent:side-ask is refused while the side is still running", async () => {
  const gate = deferred();
  const { loop, bus } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");

  bus.emit("agent:side-ask", { id, text: "follow up" });
  await until(() => errors.length > 0, "the refusal");
  assert.match(errors[0]!, /still running/);

  gate.resolve();
  await waitDone(events, 1);
  await loop.dispose();
});

test("switching into a running side is refused; into a finished one it works", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");

  bus.emit("agent:quest-switch", { id });
  await until(() => errors.length > 0, "the refusal");
  assert.match(errors[0]!, /still running/);
  assert.equal(activeId(bus), "main");

  gate.resolve();
  await waitDone(events, 1);

  // Once done it is a normal quest: the switch works while main is idle.
  bus.emit("agent:quest-switch", { id });
  await until(() => activeId(bus) === id, "the switch into the side");
  const snap = loop.snapshot().messages;
  assert.deepEqual(snap.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(
    snap.filter((m) => m.role === "assistant").map((m) => String(m.content)),
    ["answer: main question", "answer: side"],
    "the side's stored messages are complete",
  );

  // From then on it runs in the main loop: a next prompt goes through main.
  await loop.run("in the side", {});
  const inSide = requests.find((r) => lastUser(r) === "in the side")!;
  assert.deepEqual(userTexts(inSide), ["main question", "side question", "in the side"]);

  // The child host retired with the switch.
  bus.emit("agent:side-ask", { id, text: "again" });
  await until(() => errors.length > 1, "the retired side refusal");
  assert.match(errors[1]!, /No such side quest/);
  await loop.dispose();
});

test("the side's tools are read-only, and none at all when main is terminal-only", async () => {
  const { loop, bus, requests } = harness((request) => `answer: ${lastUser(request)}`);
  const events = sideEvents(bus);
  const tool = (name: string, modifiesFiles = false): ToolDefinition => ({
    name,
    description: name,
    input_schema: {},
    ...(modifiesFiles ? { modifiesFiles: true } : {}),
    execute: async () => ({ content: `${name} result`, exitCode: 0, isError: false }),
  });
  for (const t of [
    tool("read"), tool("write", true), tool("spawn_agent"), tool("run_workflow"),
    tool("terminal_keys"), tool("user_shell"), tool("suggest_command"),
  ]) {
    loop.registerTool(t);
  }

  await loop.run("main question", {});
  await startSide(bus, events, "side question");
  await waitDone(events, 1);
  const sideRequest = requests.find((r) => lastUser(r) === "side question")!;
  assert.deepEqual(
    toolNames(sideRequest).sort(),
    ["read"],
    "no write, no delegation, no live-shell tools, nothing staged at your prompt",
  );

  // Terminal-only main: the side gets no tools at all.
  await loop.run("terminal question", { terminalOnly: true });
  await startSide(bus, events, "terminal side");
  await waitDone(events, 2);
  const terminalRequest = requests.find((r) => lastUser(r) === "terminal side")!;
  assert.equal(terminalRequest.tools, undefined, "no tools in a terminal-only mode");
  await loop.dispose();
});

test("a rewind that drops a running side cancels it first", async () => {
  const gate = deferred();
  const { loop, bus } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("first", {});
  await loop.run("second", {});
  const [, p2] = prompts(bus);
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");
  assert.equal(quests(bus).find((q) => q.id === id)!.forkPromptId, p2!.id);

  // Back to before second: the side forked at second's answer, so it goes.
  bus.emit("agent:rewind", { id: p2!.id });
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, "cancelled");
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first"]);
  gate.resolve();
  await loop.dispose();
});

test("agent:reset-session cancels a running side", async () => {
  const gate = deferred();
  const { loop, bus } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");

  bus.emit("agent:reset-session", {});
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, "cancelled");
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  gate.resolve();
  await loop.dispose();
});

test("agent:side-cancel cancels the running answer and keeps the quest", async () => {
  const gate = deferred();
  const { loop, bus } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");

  bus.emit("agent:side-cancel", { id });
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, "cancelled");
  const side = quests(bus).find((q) => q.id === id)!;
  assert.equal(side.running, undefined, "no longer running");
  assert.deepEqual(side.prompts.map((p) => p.text), ["side question"], "the quest and its prompt stay");

  // An unknown side is refused.
  bus.emit("agent:side-cancel", { id: "no-such-side" });
  await until(() => errors.length > 0, "the unknown-side refusal");
  assert.match(errors[0]!, /No such side quest/);
  gate.resolve();
  await loop.dispose();
});

test("several sides run at once, and main answers while they run", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request) => {
    const text = lastUser(request);
    if (text === "main while sides run") return { content: "answer: main", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const first = await startSide(bus, events, "side one");
  const second = await startSide(bus, events, "side two");
  assert.notEqual(first.id, second.id);
  await waitDone(events, 2);
  assert.deepEqual(
    quests(bus).filter((q) => q.id !== "main").map((q) => q.prompts.map((p) => p.text)),
    [["side one"], ["side two"]],
  );

  // Main answers while both sides are done — and could answer while they ran.
  const mainRun = loop.run("main while sides run", {});
  await until(() => requests.some((r) => lastUser(r) === "main while sides run"), "main's turn");
  gate.resolve();
  await mainRun;
  assert.deepEqual(prompts(bus).map((p) => p.text), ["main question", "main while sides run"]);
  await loop.dispose();
});

test("disposing the loop cancels running sides", async () => {
  const gate = deferred();
  const { loop, bus } = harness((request) => {
    const text = lastUser(request);
    if (text === "side question") return { content: "answer: side", hold: gate.promise };
    return `answer: ${text}`;
  });
  const events = sideEvents(bus);
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => quests(bus).some((q) => q.id === id && q.running), "the side running");

  const disposed = loop.dispose();
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, "cancelled");
  await disposed;
  gate.resolve();
});

test("a side's tool calls run on its child host and are kept in its messages", async () => {
  const { loop, bus, requests } = harness((request) => {
    const last = request.messages.at(-1);
    if (last?.role === "tool") return "answer: after tool";
    if (lastUser(request) === "side question") {
      return { content: "", toolCalls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] };
    }
    return `answer: ${lastUser(request)}`;
  });
  const events = sideEvents(bus);
  const runs: string[] = [];
  loop.registerTool({
    name: "read",
    description: "read",
    input_schema: {},
    execute: async () => {
      runs.push("read");
      return { content: "read result", exitCode: 0, isError: false };
    },
  });
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, undefined);
  assert.deepEqual(runs, ["read"], "the tool ran on the child host");

  // The tool result is in the side's stored messages: switch in and look.
  bus.emit("agent:quest-switch", { id });
  await until(() => activeId(bus) === id, "the switch into the side");
  const snap = loop.snapshot().messages;
  assert.deepEqual(snap.map((m) => m.role), ["user", "assistant", "user", "assistant", "tool", "assistant"]);
  const toolMsg = snap[4] as any;
  assert.equal(toolMsg.tool_call_id, "call-1");
  assert.equal(String(toolMsg.content), "read result");
  await loop.dispose();
});

test("a side cancelled mid-answer stores no dangling tool calls", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request) => {
    if (lastUser(request) === "side question") {
      // The tool call streams, then the answer hangs mid-stream.
      return {
        content: "",
        toolCalls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }],
        holdAfterFirstChunk: gate.promise,
      };
    }
    return `answer: ${lastUser(request)}`;
  });
  const events = sideEvents(bus);
  loop.registerTool({
    name: "read",
    description: "read",
    input_schema: {},
    execute: async () => ({ content: "read result", exitCode: 0, isError: false }),
  });
  await loop.run("main question", {});
  const { id } = await startSide(bus, events, "side question");
  await until(() => requests.some((r) => lastUser(r) === "side question"), "the side's request");
  bus.emit("agent:side-cancel", { id });
  await waitDone(events, 1);
  assert.equal(events.done[0]!.error, "cancelled");
  gate.resolve();

  // The stored messages are valid for the main loop: the call the answer never
  // answered is stubbed, not left dangling.
  bus.emit("agent:quest-switch", { id });
  await until(() => activeId(bus) === id, "the switch into the side");
  const snap = loop.snapshot().messages;
  assert.deepEqual(snap.map((m) => m.role), ["user", "assistant", "user", "assistant", "tool"]);
  const toolMsg = snap.at(-1) as any;
  assert.equal(toolMsg.tool_call_id, "call-1");
  assert.match(String(toolMsg.content), /\[cancelled\]/);

  // And the main loop can continue from them.
  await loop.run("after the side", {});
  await loop.dispose();
});
