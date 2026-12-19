import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Set before importing anything of src: the config dir (and with it the
// conversations folder) is resolved at module load, and it must be a temp
// dir, never the user's home.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-resume-test-"));
process.env.AGENT_SH_HOME = HOME;

const { AgentLoop } = await import("../../src/agent/agent-loop.js");
const { EventBus } = await import("../../src/core/event-bus.js");
const { HandlerRegistry } = await import("../../src/utils/handler-registry.js");
const store = await import("../../src/agent/conversation-store.js");

type LlmClient = import("../../src/agent/llm-client.js").LlmClient;
type EventBusT = InstanceType<typeof EventBus>;

const opts = { systemPrompt: "s", dynamicContext: "" };

type Reply = string | Error | { content: string; hold?: Promise<void> };

let harnessCounter = 0;

function harness(respond?: (request: any, n: number) => Reply, cwd?: string) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  // A fresh folder per harness, so tests do not see each other's files.
  const folder = cwd ?? path.join(HOME, `proj-${++harnessCounter}`);
  handlers.define("cwd", () => folder);
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("query-context:build", () => "");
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
  const loop = new AgentLoop({ handlers, bus, llmClient, ambientContext: false, saveConversations: true });
  loop.wire();
  return { loop, bus, requests, folder };
}

const quests = (bus: EventBusT) => bus.emitPipe("agent:get-quests", { quests: [] }).quests;
const prompts = (bus: EventBusT) => bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
const activeId = (bus: EventBusT) => quests(bus).find((q) => q.active)!.id;
const conversations = (bus: EventBusT, folder?: string, key?: string) =>
  bus.emitPipe("agent:get-conversations", {
    ...(folder !== undefined ? { folder } : {}),
    ...(key !== undefined ? { key } : {}),
    conversations: [],
  }).conversations;

const lastUser = (request: any): string => {
  const users = request.messages.filter((m: any) => m.role === "user");
  return String(users.at(-1)?.content ?? "");
};

/** The typed text of the user messages (wrappers stripped to the last line). */
const userTexts = (messages: any[]): string[] =>
  messages.filter((m) => m.role === "user").map((m) => String(m.content).split("\n").at(-1));

/** The saved conversation files of a folder: their ids. */
function savedIds(folder: string): string[] {
  const dir = store.conversationsDir(folder);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json") && n !== "index.json")
    .map((n) => n.slice(0, -".json".length))
    .sort();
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

/** Submit through agent:submit (as the shell does) and wait for the turn. */
async function submit(bus: EventBusT, query: string, key?: string): Promise<void> {
  const done = new Promise<void>((r) => bus.on("agent:processing-done", () => r()));
  bus.emit("agent:submit", { query, ...(key !== undefined ? { key } : {}) });
  await done;
}

test("a turn saves the conversation, and the next turn updates the same file", async () => {
  const { loop, folder } = harness();
  await loop.run("first", opts);
  const ids = savedIds(folder);
  assert.equal(ids.length, 1);
  const rec = store.loadConversation(folder, ids[0]!);
  assert.equal(rec.version, 1);
  assert.equal(rec.id, ids[0]);
  assert.equal(rec.folder, folder, "the cwd of the first query");
  assert.equal(rec.key, undefined);
  assert.equal(rec.firstPrompt, "first");
  assert.equal(rec.prompts, 1);
  assert.equal(rec.sidequests, 0);
  assert.equal(typeof rec.createdAt, "number");
  assert.equal(typeof rec.updatedAt, "number");
  assert.equal(rec.tree.activeId, "main");
  assert.equal(rec.tree.quests.length, 1);
  assert.deepEqual(rec.tree.quests[0]!.messages.map((m: any) => m.role), ["user", "assistant"]);

  await loop.run("second", opts);
  assert.deepEqual(savedIds(folder), ids, "the same file, not a new one");
  const again = store.loadConversation(folder, ids[0]!);
  assert.equal(again.id, rec.id);
  assert.equal(again.prompts, 2);
  assert.equal(again.createdAt, rec.createdAt);
  assert.ok(again.updatedAt >= rec.updatedAt);
  await loop.dispose();
});

test("the key of the conversation's first query is stored", async () => {
  const { loop, bus, folder } = harness();
  await submit(bus, "one", ">");
  await submit(bus, "two", "#");
  const ids = savedIds(folder);
  assert.equal(ids.length, 1);
  const rec = store.loadConversation(folder, ids[0]!);
  assert.equal(rec.key, ">", "the first query's key wins, not the later one");
  assert.equal(rec.prompts, 2);
  // The listing filters by that key.
  bus.emit("agent:reset-session", {});
  assert.deepEqual(conversations(bus, undefined, ">").map((c) => c.id), [rec.id]);
  assert.deepEqual(conversations(bus, undefined, "#"), []);
  await loop.dispose();
});

test("get-conversations leaves out the open conversation; after a reset it lists the saved one", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  const ids = savedIds(folder);
  assert.equal(ids.length, 1);
  assert.deepEqual(conversations(bus), [], "the open conversation is left out, though saved");
  bus.emit("agent:reset-session", {});
  const listed = conversations(bus);
  assert.deepEqual(listed.map((c) => c.id), ids);
  assert.equal(listed[0]!.firstPrompt, "first");
  assert.equal(listed[0]!.prompts, 1);
  assert.equal(listed[0]!.sidequests, 0);
  assert.deepEqual(savedIds(folder), ids, "the fresh tree has no file of its own");
  await loop.dispose();
});

test("a quest start and a quest switch save the tree", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  await loop.run("second", opts);
  const [p1] = prompts(bus);
  const id = savedIds(folder)[0]!;

  bus.emit("agent:quest-start", { fromPromptId: p1!.id });
  const sideId = activeId(bus);
  assert.notEqual(sideId, "main");
  let rec = store.loadConversation(folder, id);
  assert.equal(rec.tree.activeId, sideId, "the start saved the new active quest");
  assert.equal(rec.tree.quests.length, 2);
  assert.equal(rec.sidequests, 1);
  assert.equal(rec.prompts, 2);

  await loop.run("side question", opts);
  rec = store.loadConversation(folder, id);
  assert.equal(rec.prompts, 3, "main's two plus the side's one");

  bus.emit("agent:quest-switch", { id: "main" });
  rec = store.loadConversation(folder, id);
  assert.equal(rec.tree.activeId, "main", "the switch saved");
  await loop.dispose();
});

test("resume loads the saved tree with its sidequest and the active quest", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  await loop.run("second", opts);
  const [p1] = prompts(bus);
  bus.emit("agent:quest-start", { fromPromptId: p1!.id });
  const sideId = activeId(bus);
  await loop.run("side question", opts);
  const id = savedIds(folder)[0]!;

  // A fresh conversation, as after a restart.
  bus.emit("agent:reset-session", {});
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);

  const resumed: any[] = [];
  bus.on("agent:conversation-resumed", (e) => resumed.push(e));
  bus.emit("agent:resume-conversation", { id });
  assert.equal(resumed.length, 1);
  assert.deepEqual(resumed[0], {
    id,
    firstPrompt: "first",
    prompts: 3,
    sidequests: 1,
    lastPrompt: "side question",
    lastAnswer: "answer 3",
  });

  // The tree is back, with the sidequest active as it was saved.
  const tree = quests(bus);
  assert.deepEqual(tree.map((q) => q.id).sort(), ["main", sideId].sort());
  assert.equal(tree.find((q) => q.active)!.id, sideId);
  assert.deepEqual(tree.find((q) => q.id === "main")!.prompts.map((p) => p.text), ["first", "second"]);
  assert.deepEqual(tree.find((q) => q.id === sideId)!.prompts.map((p) => p.text), ["side question"]);

  // The active quest's messages are in the LiveView.
  const snap = loop.snapshot().messages as any[];
  assert.deepEqual(snap.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(userTexts(snap), ["first", "side question"]);
  await loop.dispose();
});

test("a later turn after resume updates the same file", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  const id = savedIds(folder)[0]!;
  bus.emit("agent:reset-session", {});
  bus.emit("agent:resume-conversation", { id });
  const before = store.loadConversation(folder, id);

  await loop.run("after resume", opts);
  assert.deepEqual(savedIds(folder), [id], "still one file, the same id");
  const after = store.loadConversation(folder, id);
  assert.equal(after.prompts, before.prompts + 1);
  assert.equal(after.createdAt, before.createdAt, "the creation time is kept");
  assert.ok(after.updatedAt >= before.updatedAt);
  assert.deepEqual(prompts(bus).map((p) => p.text), ["first", "after resume"]);
  await loop.dispose();
});

test("resume is refused while ash is busy", async () => {
  const gate = deferred();
  const { loop, bus, requests, folder } = harness((request, n) => {
    if (lastUser(request).includes("hold me")) return { content: `answer ${n}`, hold: gate.promise };
    return `answer ${n}`;
  });
  await loop.run("first", opts);
  const id = savedIds(folder)[0]!;
  bus.emit("agent:reset-session", {});
  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const resumed: unknown[] = [];
  bus.on("agent:conversation-resumed", (e) => resumed.push(e));

  const running = loop.run("hold me", opts);
  await until(() => requests.some((r) => lastUser(r).includes("hold me")), "the running turn");
  bus.emit("agent:resume-conversation", { id });
  assert.deepEqual(errors, ["Cannot resume a conversation while the agent is answering."]);
  assert.equal(resumed.length, 0);
  assert.equal(activeId(bus), "main", "nothing changed");
  gate.resolve();
  await running;
  await loop.dispose();
});

test("resume of a broken file changes nothing", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  const id = savedIds(folder)[0]!;
  bus.emit("agent:reset-session", {});
  const file = path.join(store.conversationsDir(folder), `${id}.json`);
  fs.writeFileSync(file, "not json");

  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const resumed: unknown[] = [];
  bus.on("agent:conversation-resumed", (e) => resumed.push(e));
  bus.emit("agent:resume-conversation", { id });
  assert.equal(resumed.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /Cannot resume that conversation/);
  // Nothing changed: still the fresh tree, no prompts.
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  assert.deepEqual(prompts(bus), []);
  assert.ok(fs.existsSync(file), "the broken file is kept, not deleted");

  // The loop still saves under its own fresh conversation id.
  await loop.run("new", opts);
  const ids = savedIds(folder);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(id), "the broken file is still there");
  await loop.dispose();
});

test("resume of a file with an unsupported tree changes nothing", async () => {
  const { loop, bus, folder } = harness();
  await loop.run("first", opts);
  const id = savedIds(folder)[0]!;
  bus.emit("agent:reset-session", {});
  const file = path.join(store.conversationsDir(folder), `${id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, "utf-8"));
  rec.tree = { version: 2, activeId: "main", quests: [] };
  fs.writeFileSync(file, JSON.stringify(rec));

  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  bus.emit("agent:resume-conversation", { id });
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /Cannot resume that conversation/);
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  assert.deepEqual(prompts(bus), []);
  await loop.dispose();
});

test("a save error never breaks a turn and is shown once per conversation", async () => {
  const folder = path.join(HOME, "proj-save-error");
  const { loop, bus } = harness(undefined, folder);
  // A regular file where the folder's conversation directory should be:
  // every save fails.
  const dir = store.conversationsDir(folder);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, "not a directory");

  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  const result = await loop.run("first", opts);
  assert.equal(result.stopReason, "completed", "the turn completes anyway");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /Could not save the conversation/);
  await loop.run("second", opts);
  assert.equal(errors.length, 1, "at most one ui:error per conversation");
  await loop.dispose();
});

test("a panel side's answer saves the tree; the side's own host saves nothing", async () => {
  const { loop, bus, folder } = harness((request) => `answer: ${lastUser(request)}`);
  const started: any[] = [];
  const done: any[] = [];
  bus.on("agent:side-started", (e) => started.push(e));
  bus.on("agent:side-done", (e) => done.push(e));
  await loop.run("main question", opts);
  bus.emit("agent:side-start", { text: "side question" });
  await until(() => done.length >= 1, "the side's answer");
  assert.equal(done[0]!.error, undefined);

  const ids = savedIds(folder);
  assert.equal(ids.length, 1, "only main's loop saves; the child host saves nothing");
  const rec = store.loadConversation(folder, ids[0]!);
  assert.equal(rec.sidequests, 1);
  assert.equal(rec.prompts, 2, "main's question plus the side's");
  assert.equal(rec.tree.quests.length, 2);
  const side = rec.tree.quests.find((q) => q.id !== "main")!;
  assert.ok(
    side.messages.some((m: any) => m.role === "user" && String(m.content).includes("side question")),
    "the side's answer is in its quest",
  );
  await loop.dispose();
});
