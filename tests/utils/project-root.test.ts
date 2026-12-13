import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { projectRoot } from "../../src/utils/project-root.js";

/** A temp folder, as os.tmpdir() names it (which may be a symlink). */
const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("a folder inside a git repository is the repository root", () => {
  const dir = tmp("project-root-repo-");
  try {
    const init = spawnSync("git", ["init", "-q", dir], { encoding: "utf8" });
    assert.equal(init.status, 0, "git init");
    const root = fs.realpathSync(dir);
    const sub = path.join(root, "src", "deep");
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(projectRoot(sub), root, "a subfolder works in the repository root");
    assert.equal(projectRoot(root), root);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a folder outside a repository is its own project, realpath'd", () => {
  const dir = tmp("project-root-plain-");
  try {
    const root = fs.realpathSync(dir);
    const sub = path.join(root, "nested");
    fs.mkdirSync(sub);
    assert.equal(projectRoot(sub), sub, "os.tmpdir() may be a symlink: the real path comes back");
    assert.equal(projectRoot(root), root);
    // A folder that is not there: git cannot run in it, and realpath fails.
    const gone = path.join(root, "gone", "deeper");
    assert.equal(projectRoot(gone), gone, "the path as given");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
