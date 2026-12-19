import test from "node:test";
import assert from "node:assert/strict";
import { buildQuestRows, firstLine, shortPromptText, type QuestRow } from "../../src/shell/quest-tree.js";
import type { QuestInfo } from "../../src/agent/quests.js";

/** A quest of agent:get-quests, with the defaults filled in. */
function qi(partial: Partial<QuestInfo> & { id: string }): QuestInfo {
  return { parentId: null, forkPromptId: null, prompts: [], active: false, ...partial };
}

/** The rows as drawn: tree lines and name together. */
const drawn = (rows: QuestRow[]): string[] => rows.map((r) => r.prefix + r.name);

test("no active quest or no root: null, so the caller keeps the flat list", () => {
  assert.equal(buildQuestRows([]), null);
  assert.equal(buildQuestRows([qi({ id: "main" })]), null, "no active quest");
  assert.equal(buildQuestRows([qi({ id: "s1", parentId: "main", active: true })]), null, "no root");
});

test("main alone, active, with no prompts yet: one row, and it is the here row", () => {
  const built = buildQuestRows([qi({ id: "main", active: true })])!;
  assert.equal(built.activeId, "main");
  assert.deepEqual(drawn(built.rows), ["main"]);
  assert.equal(built.rows[0]!.here, true);
  assert.equal(built.rows[0]!.description, "● here");
});

test("a sidequest whose fork prompt is not listed sits under its parent quest's row", () => {
  // s1 is collapsed (off the path), so its prompts are not listed; s2 forked
  // from one of them has no prompt row to sit under — it goes under s1's row.
  const built = buildQuestRows([
    qi({ id: "main", active: true, prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side prompt" }] }),
    qi({ id: "s2", parentId: "s1", forkPromptId: "a1", prompts: [{ id: "b1", text: "nested" }] }),
  ])!;
  assert.deepEqual(drawn(built.rows), [
    "main",
    "└─ one",
    "   └─ ◇ side prompt",
    "      └─ ◇ nested",
  ]);
  assert.equal(built.rows[2]!.dim, true, "both collapsed sides are dim");
  assert.equal(built.rows[3]!.dim, true);
  assert.equal(built.rows[2]!.description, "1 prompt");
  assert.equal(built.rows[1]!.here, true, "main's last prompt is the here row");
});

test("a collapsed sidequest says '1 prompt' for one, 'N prompts' for more", () => {
  const one = buildQuestRows([
    qi({ id: "main", active: true, prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side" }] }),
  ])!;
  assert.equal(one.rows.find((r) => r.questId === "s1")!.description, "1 prompt");
  const two = buildQuestRows([
    qi({ id: "main", active: true, prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side" }, { id: "a2", text: "more" }] }),
  ])!;
  assert.equal(two.rows.find((r) => r.questId === "s1")!.description, "2 prompts");
});

test("a sidequest whose fork prompt is gone (compaction) sits under its parent quest's row", () => {
  const built = buildQuestRows([
    qi({ id: "main", prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", active: true, prompts: [{ id: "a1", text: "side" }] }),
    qi({ id: "s2", parentId: "s1", forkPromptId: "gone", prompts: [{ id: "b1", text: "orphan" }] }),
  ])!;
  // s1 is expanded (the active quest); s2's fork prompt is nowhere, so s2
  // sits under s1's row, after s1's prompts.
  assert.deepEqual(drawn(built.rows), [
    "main",
    "└─ one",
    "   └─ ◇ sidequest",
    "      ├─ side",
    "      └─ ◇ orphan",
  ]);
  const here = built.rows.find((r) => r.here)!;
  assert.equal(here.promptId, "a1", "the active quest's last prompt is the here row");
});

test("an active sidequest with no prompts yet: its own row is the here row", () => {
  const built = buildQuestRows([
    qi({ id: "main", prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", active: true }),
  ])!;
  assert.deepEqual(drawn(built.rows), ["main", "└─ one", "   └─ ◇ sidequest"]);
  const here = built.rows.find((r) => r.here)!;
  assert.equal(here.questId, "s1");
  assert.equal(here.kind, "quest");
  assert.equal(here.description, "● here");
});

test("a running sidequest says so in its description", () => {
  const built = buildQuestRows([
    qi({ id: "main", active: true, prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", running: true, prompts: [{ id: "a1", text: "side" }, { id: "a2", text: "more" }] }),
  ])!;
  const side = built.rows.find((r) => r.questId === "s1")!;
  assert.equal(side.description, "running · 2 prompts");
  assert.equal(side.dim, true);
});

test("quest rows carry what Enter needs: ancestors, short names, and the prompt rows their quest", () => {
  const built = buildQuestRows([
    qi({ id: "main", prompts: [{ id: "m1", text: "one" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side question" }] }),
    qi({ id: "s2", parentId: "s1", forkPromptId: "a1", active: true, prompts: [{ id: "b1", text: "nested" }] }),
  ])!;
  assert.equal(built.activeId, "s2");
  const byQuest = new Map(built.rows.filter((r) => r.kind === "quest").map((r) => [r.questId, r]));
  assert.equal(byQuest.get("main")!.ancestor, true);
  assert.equal(byQuest.get("main")!.shortName, "main");
  assert.equal(byQuest.get("s1")!.ancestor, true);
  assert.equal(byQuest.get("s1")!.shortName, "side question", "a side is named by its first prompt");
  assert.equal(byQuest.get("s2")!.ancestor, undefined, "the active quest is not its own ancestor");
  const prompt = built.rows.find((r) => r.promptId === "b1")!;
  assert.equal(prompt.kind, "prompt");
  assert.equal(prompt.questId, "s2");
  assert.equal(prompt.promptText, "nested");
});

test("firstLine and shortPromptText", () => {
  assert.equal(firstLine("  first line  \nsecond line"), "first line");
  assert.equal(firstLine("\n\nonly"), "only");
  assert.equal(shortPromptText("first\nsecond"), "first");
  assert.equal(shortPromptText("short"), "short");
  assert.equal(shortPromptText("x".repeat(100)), `${"x".repeat(39)}…`, "cut at 40 columns with an ellipsis");
});
