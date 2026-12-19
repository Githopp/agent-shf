import test from "node:test";
import assert from "node:assert/strict";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { AgentShMessage, LlmClient } from "../../src/agent/llm-client.js";
import { QuestTree } from "../../src/agent/quests.js";
import { stripContextWrappers } from "../../src/agent/session-store.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";

const opts = { systemPrompt: "s", dynamicContext: "" };

type Reply = string | Error | { content: string; hold?: Promise<void> };

function harness(respond?: (request: any, n: number) => Reply) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  handlers.define("cwd", () => process.cwd());
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("query-context:build", () => "<shell_events>ls</shell_events>");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off" }) }));
  const llmClient = {
    model: "fake-model",
    async stream(request: any) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const n = requests.length;
      const reply = respond ? respond(request, n) : `answer ${n}`;
      if (reply instanceof Error) throw reply;
      const content = typeof reply === "string" ? reply : reply.content;
      const hold = typeof reply === "string" ? undefined : reply.hold;
      return (async function* () {
        if (hold) await hold;
        yield { choices: [{ delta: { content } }] };
        yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      })();
    },
  } as unknown as LlmClient;
  const loop = new AgentLoop({ handlers, bus, llmClient, ambientContext: false });
  loop.wire();
  return { loop, bus, requests };
}

const userTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content).split("\n").at(-1));

const assistantTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "assistant").map((m: any) => String(m.content));

const lastUserContent = (request: any): string =>
  String(request.messages.filter((m: any) => m.role === "user").at(-1).content);

const quests = (bus: EventBus) => bus.emitPipe("agent:get-quests", { quests: [] }).quests;
const prompts = (bus: EventBus) => bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
const activeId = (bus: EventBus) => quests(bus).find((q) => q.active)!.id;

const SUMMARY_START = "Sum up this sidequest";
const isSummaryRequest = (request: any): boolean => {
  const last = request.messages?.at(-1);
  return last?.role === "user" && typeof last.content === "string" && last.content.startsWith(SUMMARY_START);
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Two prompts in main, then a sidequest after the first one's answer (active). */
async function mainWithSide(loop: AgentLoop, bus: EventBus) {
  await loop.run("first", opts);
  await loop.run("second", opts);
  const p1 = prompts(bus)[0]!;
  bus.emit("agent:quest-start", { fromPromptId: p1.id });
  const side = quests(bus).find((q) => q.active)!;
  assert.notEqual(side.id, "main");
  return { p1, side };
}

test("a fresh conversation has only main in the quest tree", async () => {
  const { loop, bus } = harness();
  assert.deepEqual(quests(bus), [
    { id: "main", parentId: null, forkPromptId: null, prompts: [], active: true },
  ]);
  await loop.dispose();
});

test("a sidequest starts after a middle prompt's answer and main is unchanged", async () => {
  const { loop, bus, requests } = harness();
  await loop.run("first", opts);
  await loop.run("second", opts);
  await loop.run("third", opts);
  const listed = prompts(bus);
  const switched: string[] = [];
  bus.on("agent:quest-switched", ({ id }) => switched.push(id));

  bus.emit("agent:quest-start", { fromPromptId: listed[1]!.id });
  assert.deepEqual(switched.length, 1, "a start emits agent:quest-switched");
  const sideId = switched[0]!;
  assert.notEqual(sideId, "main");

  const tree = quests(bus);
  assert.equal(tree.length, 2);
  const main = tree.find((q) => q.id === "main")!;
  const side = tree.find((q) => q.id === sideId)!;
  assert.equal(side.parentId, "main");
  assert.equal(side.forkPromptId, listed[1]!.id);
  assert.equal(side.active, true);
  assert.equal(main.active, false);
  assert.deepEqual(side.prompts, [], "no own prompts yet");
  assert.deepEqual(main.prompts.map((p) => p.text), ["first", "second", "third"]);

  // The sidequest's messages end with that prompt's full answer.
  const snap = loop.snapshot().messages;
  assert.deepEqual(snap.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(
    snap.filter((m) => m.role === "assistant").map((m) => m.content),
    ["answer 1", "answer 2"],
    "up to and including the fork prompt's answer, not the later ones",
  );

  await loop.run("side question", opts);
  assert.deepEqual(userTexts(requests.at(-1)), ["first", "second", "side question"]);
  assert.deepEqual(assistantTexts(requests.at(-1)), ["answer 1", "answer 2"]);
  assert.deepEqual(quests(bus).find((q) => q.id === sideId)!.prompts.map((p) => p.text), ["side question"]);

  // Main is unchanged.
  bus.emit("agent:quest-switch", { id: "main" });
  assert.equal(activeId(bus), "main");
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first", "second", "third"]);
  assert.equal(loop.snapshot().messages.length, 6);

  // An unknown prompt is refused.
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  bus.emit("agent:quest-start", { fromPromptId: "no-such-prompt" });
  assert.match(errors[0] ?? "", /no longer in the conversation/);
  await loop.dispose();
});

test("switching back and forth keeps each quest's own messages", async () => {
  const { loop, bus, requests } = harness();
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  assert.deepEqual(userTexts(requests.at(-1)), ["first", "side question"]);

  bus.emit("agent:quest-switch", { id: "main" });
  await loop.run("main question", opts);
  assert.deepEqual(userTexts(requests.at(-1)), ["first", "second", "main question"]);

  bus.emit("agent:quest-switch", { id: side.id });
  await loop.run("side question two", opts);
  const texts = userTexts(requests.at(-1));
  assert.deepEqual(texts, ["first", "side question", "side question two"]);
  assert.ok(!texts.includes("second") && !texts.includes("main question"), "main's later prompts stay out of the sidequest");

  const tree = quests(bus);
  assert.deepEqual(tree.find((q) => q.id === "main")!.prompts.map((p) => p.text), ["first", "second", "main question"]);
  assert.deepEqual(tree.find((q) => q.id === side.id)!.prompts.map((p) => p.text), ["side question", "side question two"]);
  await loop.dispose();
});

test("a switch back to main with summary puts it in front of main's next prompt", async () => {
  const { loop, bus, requests } = harness((request, n) =>
    isSummaryRequest(request) ? "SUM text" : `answer ${n}`);
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);

  const summaries: Array<{ questId: string; targetId: string; text: string }> = [];
  bus.on("agent:quest-summary", (e) => summaries.push(e));
  const switched = new Promise<string>((resolve) => bus.on("agent:quest-switched", ({ id }) => resolve(id)));

  bus.emit("agent:quest-switch", { id: "main", summary: true });
  assert.equal(await switched, "main");
  assert.deepEqual(summaries, [{ questId: side.id, targetId: "main", text: "SUM text" }]);

  // The summary request: the sidequest's messages plus the instruction, no tools.
  const summaryRequest = requests.find(isSummaryRequest);
  assert.ok(summaryRequest, "a summary request was made");
  assert.equal(summaryRequest.tools, undefined, "no tools");
  assert.equal(summaryRequest.model, "fake-model", "the same model its queries use");
  const texts = userTexts(summaryRequest);
  assert.deepEqual(texts.slice(0, -1), ["first", "side question"], "the sidequest's messages");
  assert.ok(texts.at(-1)!.startsWith(SUMMARY_START), "the instruction is the last user message");

  // Neither history keeps the request or its answer.
  const mainSnap = loop.snapshot().messages;
  assert.equal(mainSnap.length, 4, "main is just its own two prompts and answers");
  for (const m of mainSnap) {
    assert.ok(!String(m.content).includes(SUMMARY_START) && !String(m.content).includes("SUM text"));
  }

  // The pending summary rides in front of main's next prompt, before query_context.
  await loop.run("after switch", opts);
  assert.equal(
    lastUserContent(requests.at(-1)),
    "<sidequest_summary>\nSUM text\n</sidequest_summary>\n\n" +
      "<query_context>\n<shell_events>ls</shell_events>\n</query_context>\n\nafter switch",
  );
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first", "second", "after switch"], "meta.prompt stays the typed text");

  // Used once.
  await loop.run("again", opts);
  assert.ok(lastUserContent(requests.at(-1)).startsWith("<query_context>"), "the summary is not repeated");

  // The sidequest's history does not have it either.
  bus.emit("agent:quest-switch", { id: side.id });
  for (const m of loop.snapshot().messages) {
    assert.ok(!String(m.content).includes(SUMMARY_START) && !String(m.content).includes("SUM text"));
  }
  await loop.dispose();
});

test("the summary flag is ignored when the target is not an ancestor", async () => {
  const { loop, bus, requests } = harness((request, n) =>
    isSummaryRequest(request) ? "SUM text" : `answer ${n}`);
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  const sidePrompt = prompts(bus).find((p) => p.text === "side question")!;
  bus.emit("agent:quest-start", { fromPromptId: sidePrompt.id });
  const child = quests(bus).find((q) => q.active)!;
  assert.equal(child.parentId, side.id);

  // From the side, the child is a descendant, not an ancestor: plain switch.
  bus.emit("agent:quest-switch", { id: side.id });
  const before = requests.length;
  const summaries: unknown[] = [];
  bus.on("agent:quest-summary", (e) => summaries.push(e));
  bus.emit("agent:quest-switch", { id: child.id, summary: true });
  assert.equal(activeId(bus), child.id);
  assert.equal(requests.length, before, "no summary request for a non-ancestor target");
  assert.equal(summaries.length, 0);
  await loop.dispose();
});

test("a failed summary still switches, with the error shown", async () => {
  const { loop, bus, requests } = harness((request, n) =>
    isSummaryRequest(request) ? new Error("model down") : `answer ${n}`);
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const summaries: unknown[] = [];
  bus.on("agent:quest-summary", (e) => summaries.push(e));
  const switched = new Promise<string>((resolve) => bus.on("agent:quest-switched", ({ id }) => resolve(id)));

  bus.emit("agent:quest-switch", { id: "main", summary: true });
  assert.equal(await switched, "main", "the switch happens anyway");
  assert.equal(summaries.length, 0);
  assert.match(errors[0] ?? "", /Sidequest summary failed: model down/);

  await loop.run("after", opts);
  assert.ok(lastUserContent(requests.at(-1)).startsWith("<query_context>"), "no summary block without a summary");
  await loop.dispose();
});

test("a cancelled summary still switches, with the error shown", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request, n) =>
    isSummaryRequest(request) ? { content: "SUM text", hold: gate.promise } : `answer ${n}`);
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const switched = new Promise<string>((resolve) => bus.on("agent:quest-switched", ({ id }) => resolve(id)));

  bus.emit("agent:quest-switch", { id: "main", summary: true });
  await until(() => requests.some(isSummaryRequest), "the summary request");
  bus.emit("agent:cancel-request", {});
  assert.equal(await switched, "main", "the switch happens anyway");
  assert.match(errors[0] ?? "", /Sidequest summary failed: cancelled/);
  gate.resolve();
  await loop.dispose();
});

test("going back in main drops the sidequests forked in the forgotten part", async () => {
  const { loop, bus } = harness();
  await loop.run("first", opts);
  await loop.run("second", opts);
  await loop.run("third", opts);
  const [p1, p2] = prompts(bus);

  bus.emit("agent:quest-start", { fromPromptId: p2!.id });
  const late = activeId(bus);
  bus.emit("agent:quest-switch", { id: "main" });
  bus.emit("agent:quest-start", { fromPromptId: p1!.id });
  const early = activeId(bus);
  bus.emit("agent:quest-switch", { id: "main" });
  assert.equal(quests(bus).length, 3);

  // Back to just before second: the sidequest forked at second is dropped,
  // the one forked at first (before the cut) keeps.
  bus.emit("agent:rewind", { id: p2!.id });
  assert.deepEqual(quests(bus).map((q) => q.id).sort(), ["main", early].sort());
  assert.ok(!quests(bus).some((q) => q.id === late));
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first"]);

  // Going back further drops the early one too.
  bus.emit("agent:rewind", { id: p1!.id });
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  await loop.dispose();
});

test("dropping a sidequest drops its own sidequests", async () => {
  const { loop, bus } = harness();
  const { p1, side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  const sidePrompt = prompts(bus).find((p) => p.text === "side question")!;
  bus.emit("agent:quest-start", { fromPromptId: sidePrompt.id });
  const child = quests(bus).find((q) => q.active)!;
  assert.equal(child.parentId, side.id);

  // Rewind inside the side, back before its own prompt: the child goes, the side stays.
  bus.emit("agent:quest-switch", { id: side.id });
  bus.emit("agent:rewind", { id: sidePrompt.id });
  assert.deepEqual(quests(bus).map((q) => q.id).sort(), ["main", side.id].sort());
  assert.equal(activeId(bus), side.id);

  // Rewind main to before first: the side (forked at first) goes too.
  bus.emit("agent:quest-switch", { id: "main" });
  bus.emit("agent:rewind", { id: p1.id });
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  await loop.dispose();
});

test("agent:reset-session and restore() give a fresh tree", async () => {
  const { loop, bus } = harness();
  await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  assert.equal(quests(bus).length, 2);

  bus.emit("agent:reset-session", {});
  assert.deepEqual(quests(bus), [
    { id: "main", parentId: null, forkPromptId: null, prompts: [], active: true },
  ]);
  assert.deepEqual(prompts(bus), []);

  await loop.run("first", opts);
  const snap = loop.snapshot();
  bus.emit("agent:quest-start", { fromPromptId: prompts(bus)[0]!.id });
  assert.equal(quests(bus).length, 2);
  loop.restore(snap);
  const tree = quests(bus);
  assert.deepEqual(tree.map((q) => q.id), ["main"], "a restored conversation is one main");
  assert.equal(tree[0]!.active, true);
  // The wire snapshot carries no prompt meta, so no prompts are listed.
  assert.deepEqual(loop.snapshot().messages, snap.messages, "main holds the restored messages");
  await loop.dispose();
});

test("start, switch and rewind are refused while ash is answering", async () => {
  const gate = deferred();
  let hold: Promise<void> | undefined;
  const { loop, bus } = harness((request, n) => (hold ? { content: `answer ${n}`, hold } : `answer ${n}`));
  const { p1, side } = await mainWithSide(loop, bus);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));

  hold = gate.promise;
  const running = loop.run("side question", opts);
  // The run is reserved synchronously.
  assert.equal(quests(bus).length, 2, "agent:get-quests answers while busy");
  assert.equal(activeId(bus), side.id);
  assert.deepEqual(prompts(bus), [], "agent:get-prompts does not answer while busy");

  bus.emit("agent:quest-start", { fromPromptId: p1.id });
  bus.emit("agent:quest-switch", { id: "main" });
  bus.emit("agent:rewind", { id: p1.id });
  assert.deepEqual(errors, [
    "Cannot start a sidequest while the agent is answering.",
    "Cannot switch quests while the agent is answering.",
    "Cannot go back while the agent is answering.",
  ]);
  await assert.rejects(loop.run("nope", opts), /AgentLoop is busy/);

  gate.resolve();
  hold = undefined;
  await running;
  bus.emit("agent:quest-switch", { id: "main" });
  assert.equal(activeId(bus), "main", "switching works again once idle");
  await loop.dispose();
});

test("queries and switches are refused while a summary is being written", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((request, n) =>
    isSummaryRequest(request) ? { content: "SUM text", hold: gate.promise } : `answer ${n}`);
  const { side } = await mainWithSide(loop, bus);
  await loop.run("side question", opts);
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const switched = new Promise<string>((resolve) => bus.on("agent:quest-switched", ({ id }) => resolve(id)));

  bus.emit("agent:quest-switch", { id: "main", summary: true });
  await until(() => requests.some(isSummaryRequest), "the summary request");

  bus.emit("agent:quest-switch", { id: side.id });
  bus.emit("agent:quest-start", { fromPromptId: "x" });
  bus.emit("agent:submit", { query: "nope" });
  await assert.rejects(loop.run("nope", opts), /AgentLoop is busy/);
  assert.deepEqual(errors, [
    "Cannot switch quests while the agent is answering.",
    "Cannot start a sidequest while the agent is answering.",
    "Cannot send while a sidequest summary is being written.",
  ]);

  gate.resolve();
  assert.equal(await switched, "main", "the first switch completes once the summary is written");
  await loop.dispose();
});

test("stripContextWrappers strips a sidequest summary too", () => {
  assert.equal(
    stripContextWrappers(
      "<sidequest_summary>\nSUM text\n</sidequest_summary>\n\n" +
        "<query_context>\n<shell_events>ls</shell_events>\n</query_context>\n\nafter switch",
    ),
    "after switch",
  );
  assert.equal(stripContextWrappers("<sidequest_summary>\nx\n</sidequest_summary>\n\nhi"), "hi");
});

test("the quest tree's JSON form round-trips", () => {
  const tree = new QuestTree();
  const turn = (promptId: string, prompt: string, answer: string): AgentShMessage[] => [
    { role: "user", content: prompt, meta: { promptId, prompt } },
    { role: "assistant", content: answer },
  ];
  const mainMsgs = [...turn("p1", "first", "a1"), ...turn("p2", "second", "a2")];
  const started = tree.start(mainMsgs, "p1");
  if (!started.ok) throw new Error(started.error);
  const sideMsgs = tree.activate(started.quest.id, mainMsgs)!;
  assert.equal(sideMsgs.length, 2, "the sidequest holds the shared prefix up to the fork answer");
  const live = [...sideMsgs, ...turn("p3", "side q", "a3")];
  tree.active.pendingSummary = "sum";

  const json = tree.toJSON(live);
  assert.equal(json.version, 1);
  assert.equal(json.activeId, started.quest.id);
  // Plain JSON: it survives a stringify/parse.
  const loaded = QuestTree.fromJSON(JSON.parse(JSON.stringify(json)));
  assert.deepEqual(loaded.toJSON(live), json);
  assert.equal(loaded.activeId, started.quest.id);
  const side = loaded.get(started.quest.id)!;
  assert.equal(side.parentId, "main");
  assert.equal(side.forkPromptId, "p1");
  assert.equal(side.pendingSummary, "sum");
  assert.deepEqual(loaded.promptsOf("main", []).map((p) => p.text), ["first", "second"]);
  assert.deepEqual(loaded.promptsOf(started.quest.id, live).map((p) => p.text), ["side q"]);

  assert.throws(() => QuestTree.fromJSON({ ...json, version: 2 } as any));
  assert.throws(() => QuestTree.fromJSON({ ...json, activeId: "nope" }));
});
