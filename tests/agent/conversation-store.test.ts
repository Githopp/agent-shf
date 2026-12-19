import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Set before importing the store: the config dir (and with it the
// conversations folder) is resolved at module load, and it must be a temp
// dir, never the user's home.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-conversation-store-test-"));
process.env.AGENT_SH_HOME = HOME;

const store = await import("../../src/agent/conversation-store.js");
const { QuestTree, promptsIn } = await import("../../src/agent/quests.js");
const { CONFIG_DIR } = await import("../../src/core/settings.js");

type SavedConversation = import("../../src/agent/conversation-store.js").SavedConversation;
type QuestTreeJson = import("../../src/agent/quests.js").QuestTreeJson;

function treeJson(firstPrompt = "hi"): QuestTreeJson {
  const tree = new QuestTree();
  const messages = [
    { role: "user", content: firstPrompt, meta: { promptId: "p1", prompt: firstPrompt } },
    { role: "assistant", content: "answer" },
  ] as any[];
  return tree.toJSON(messages);
}

let counter = 0;
function record(folder: string, over: Partial<SavedConversation> = {}): SavedConversation {
  return {
    version: 1,
    id: `c${++counter}`,
    folder,
    key: ">",
    createdAt: 1000,
    updatedAt: 1000,
    firstPrompt: "hi",
    prompts: 1,
    sidequests: 0,
    tree: treeJson(),
    ...over,
  };
}

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

test("save, list and load round-trip", () => {
  const folder = path.join(HOME, "proj-roundtrip");
  const rec = record(folder, {
    id: "c1",
    firstPrompt: "fix the build",
    prompts: 3,
    sidequests: 1,
    createdAt: 111,
    updatedAt: 222,
  });
  store.saveConversation(rec);
  assert.deepEqual(store.listConversations(folder), [
    { id: "c1", key: ">", createdAt: 111, updatedAt: 222, firstPrompt: "fix the build", prompts: 3, sidequests: 1 },
  ]);
  const loaded = store.loadConversation(folder, "c1");
  assert.deepEqual(loaded, rec);
  // The tree survives the round trip.
  const tree = QuestTree.fromJSON(loaded.tree);
  assert.equal(tree.activeId, "main");
  assert.deepEqual(promptsIn(loaded.tree.quests[0]!.messages as any[]).map((p) => p.text), ["hi"]);
});

test("listing is newest updatedAt first", () => {
  const folder = path.join(HOME, "proj-order");
  store.saveConversation(record(folder, { id: "c1", updatedAt: 1000 }));
  store.saveConversation(record(folder, { id: "c2", updatedAt: 3000 }));
  store.saveConversation(record(folder, { id: "c3", updatedAt: 2000 }));
  assert.deepEqual(store.listConversations(folder).map((c) => c.id), ["c2", "c3", "c1"]);
});

test("listing filters by the key that started the conversation", () => {
  const folder = path.join(HOME, "proj-key");
  store.saveConversation(record(folder, { id: "c1", key: ">" }));
  store.saveConversation(record(folder, { id: "c2", key: "#" }));
  store.saveConversation(record(folder, { id: "c3", key: undefined }));
  assert.deepEqual(store.listConversations(folder, { key: ">" }).map((c) => c.id), ["c1"]);
  assert.deepEqual(store.listConversations(folder, { key: "#" }).map((c) => c.id), ["c2"]);
  assert.deepEqual(store.listConversations(folder).map((c) => c.id).sort(), ["c1", "c2", "c3"]);
});

test("listing shows at most 30, the newest, and honours the limit", () => {
  const folder = path.join(HOME, "proj-limit");
  for (let i = 1; i <= 35; i++) {
    store.saveConversation(record(folder, { id: `c${i}`, updatedAt: i }));
  }
  const listed = store.listConversations(folder);
  assert.equal(listed.length, 30);
  assert.equal(listed[0]!.id, "c35", "newest first");
  assert.equal(listed.at(-1)!.id, "c6", "the 30 newest of 35");
  assert.equal(store.listConversations(folder, { limit: 5 }).length, 5);
});

test("exclude leaves one conversation out", () => {
  const folder = path.join(HOME, "proj-exclude");
  store.saveConversation(record(folder, { id: "c1", updatedAt: 1 }));
  store.saveConversation(record(folder, { id: "c2", updatedAt: 2 }));
  assert.deepEqual(store.listConversations(folder, { exclude: "c2" }).map((c) => c.id), ["c1"]);
});

test("a folder with no directory lists empty", () => {
  assert.deepEqual(store.listConversations(path.join(HOME, "no-such-folder")), []);
});

test("a file that cannot be read is left out of the listing, not deleted", () => {
  const folder = path.join(HOME, "proj-broken");
  store.saveConversation(record(folder, { id: "c1", updatedAt: 1 }));
  store.saveConversation(record(folder, { id: "c2", updatedAt: 2 }));
  const dir = store.conversationsDir(folder);
  // Break one file and the index, so the listing rebuilds from the files.
  fs.writeFileSync(path.join(dir, "c2.json"), "not json at all");
  fs.writeFileSync(path.join(dir, "index.json"), "broken");
  assert.deepEqual(store.listConversations(folder).map((c) => c.id), ["c1"]);
  assert.ok(fs.existsSync(path.join(dir, "c2.json")), "the broken file is kept");
  // The rebuilt index is written back and the listing stays correct.
  assert.deepEqual(store.listConversations(folder).map((c) => c.id), ["c1"]);
});

test("a file that lost its read permission is left out until it is readable again", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root bypasses file permissions");
    return;
  }
  const folder = path.join(HOME, "proj-unreadable");
  store.saveConversation(record(folder, { id: "c1" }));
  const file = path.join(store.conversationsDir(folder), "c1.json");
  fs.chmodSync(file, 0o000);
  try {
    assert.deepEqual(store.listConversations(folder), []);
    assert.ok(fs.existsSync(file), "the file is not deleted");
  } finally {
    fs.chmodSync(file, 0o600);
  }
  assert.deepEqual(store.listConversations(folder).map((c) => c.id), ["c1"]);
});

test("directories are 0700 and files 0600", () => {
  const folder = path.join(HOME, "proj-perms");
  store.saveConversation(record(folder, { id: "c1" }));
  const dir = store.conversationsDir(folder);
  assert.equal(CONFIG_DIR, HOME, "the config dir honours AGENT_SH_HOME");
  assert.equal(mode(path.join(CONFIG_DIR, "conversations")), 0o700);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, "c1.json")), 0o600);
  assert.equal(mode(path.join(dir, "index.json")), 0o600);
});

test("listing does not parse the full trees", () => {
  const folder = path.join(HOME, "proj-no-parse");
  store.saveConversation(record(folder, { id: "c1", updatedAt: 1, firstPrompt: "one" }));
  store.saveConversation(record(folder, { id: "c2", updatedAt: 2, firstPrompt: "two" }));
  const dir = store.conversationsDir(folder);
  // Garbage in both conversation files: a listing that parsed them would
  // fail or lose them; the small index carries the metadata.
  fs.writeFileSync(path.join(dir, "c1.json"), "x".repeat(100000));
  fs.writeFileSync(path.join(dir, "c2.json"), "{broken");
  const listed = store.listConversations(folder);
  assert.deepEqual(listed.map((c) => c.id), ["c2", "c1"]);
  assert.deepEqual(listed.map((c) => c.firstPrompt), ["two", "one"]);
});

test("load throws for a missing, broken or unsupported file", () => {
  const folder = path.join(HOME, "proj-load");
  assert.throws(() => store.loadConversation(folder, "nope"), /Cannot read/);
  store.saveConversation(record(folder, { id: "c1" }));
  const file = path.join(store.conversationsDir(folder), "c1.json");
  fs.writeFileSync(file, "garbage");
  assert.throws(() => store.loadConversation(folder, "c1"), /Cannot read/);
  fs.writeFileSync(file, JSON.stringify({ version: 2, id: "c1" }));
  assert.throws(() => store.loadConversation(folder, "c1"), /Unsupported/);
  // An id that would leave the folder is refused.
  assert.throws(() => store.loadConversation(folder, "../etc/passwd"), /Invalid conversation id/);
});
