/** `diff:compute`: how a bridge with no copy of agent-sh gets a file diff to
 *  show (examples/extensions/pi-bridge asks the host through this). */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../src/shell/host-types.js";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-diff-handler-test-"));

const { createCore } = await import("../../src/core/index.js");

test("diff:compute gives a changed file's lines, added and removed counted", () => {
  const core = createCore({} as AppConfig);
  const diff = core.handlers.call("diff:compute", "a\n", "b\n");

  assert.deepEqual([diff.added, diff.removed, diff.isIdentical, diff.isNewFile], [1, 1, false, false]);
  assert.deepEqual(diff.hunks[0].lines.map((l: { type: string; oldNo: number | null; newNo: number | null; text: string }) =>
    [l.type, l.oldNo, l.newNo, l.text]), [
    ["removed", 1, null, "a"],
    ["added", null, 1, "b"],
  ]);
});

test("diff:compute with no old text (a new file): every line added", () => {
  const core = createCore({} as AppConfig);
  const diff = core.handlers.call("diff:compute", null, "one\ntwo");

  assert.deepEqual([diff.added, diff.removed, diff.isNewFile], [2, 0, true]);
  assert.deepEqual(diff.hunks[0].lines.map((l: { text: string }) => l.text), ["one", "two"]);
});

test("diff:compute of the same text: identical, nothing to show", () => {
  const core = createCore({} as AppConfig);
  const diff = core.handlers.call("diff:compute", "a\n", "a\n");

  assert.deepEqual([diff.added, diff.removed, diff.isIdentical], [0, 0, true]);
});
