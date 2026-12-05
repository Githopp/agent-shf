import test from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import { executeArgv, executeCommand, findBash } from "../../src/utils/executor.js";

const noBash = findBash() ? false : "no bash";

test("a command's whole output is in the result, also when exit comes before the last of it", { skip: noBash }, async () => {
  for (let i = 0; i < 20; i++) {
    const { session, done } = executeCommand({ command: "printf '%s\\n' one two; printf 'x%.0s' $(seq 1 3000)", cwd: os.tmpdir() });
    await done;
    assert.equal(session.exitCode, 0);
    assert.equal(session.output.length, "one\ntwo\n".length + 3000, `run ${i}`);
  }
  const { session, done } = executeArgv({ file: "sh", args: ["-c", "echo argv-out"], cwd: os.tmpdir() });
  await done;
  assert.equal(session.output.trim(), "argv-out");
});

test("a background job that keeps the output open does not hold the result", { skip: noBash }, async () => {
  const started = Date.now();
  const { session, done } = executeCommand({ command: "sleep 3 & echo hi", cwd: os.tmpdir() });
  await done;
  assert.equal(session.output.trim(), "hi");
  assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);
});
