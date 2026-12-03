import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildStaticByCwd } = await import("../../src/agent/system-prompt.js");

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-sh-conventions-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("a project AGENTS.md reaches ash's system prompt", () => {
  const dir = project({ "AGENTS.md": "AGENTS_RULE" });
  try {
    assert.match(buildStaticByCwd(dir), /AGENTS_RULE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLAUDE.md still wins over AGENTS.md in the same directory (one file each)", () => {
  const dir = project({ "CLAUDE.md": "CLAUDE_RULE", "AGENTS.md": "AGENTS_RULE" });
  try {
    const prompt = buildStaticByCwd(dir);
    assert.match(prompt, /CLAUDE_RULE/);
    assert.doesNotMatch(prompt, /AGENTS_RULE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
