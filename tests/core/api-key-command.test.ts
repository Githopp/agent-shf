import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "agent-sh-api-key-command-"));
process.env.AGENT_SH_HOME = home;
process.env.AGENT_SH_TEST_KEY = "from-env";

const { resolveProvider, reloadSettings } = await import("../../src/core/settings.js");
const { resolveApiKey } = await import("../../src/cli/auth/keys.js");

const runs = join(home, "runs");
writeFileSync(join(home, "settings.json"), JSON.stringify({
  providers: {
    cmd: { baseURL: "http://x/v1", apiKey: `!echo run >> '${runs}'; printf '  secret-1 \\n'` },
    failing: { baseURL: "http://x/v1", apiKey: "!echo leaked-output; exit 3" },
    env: { baseURL: "http://x/v1", apiKey: "$AGENT_SH_TEST_KEY" },
  },
}));
reloadSettings();

test("an apiKey starting with ! is the trimmed output of that command, run once", () => {
  assert.equal(resolveProvider("cmd")!.apiKey, "secret-1");
  assert.equal(resolveProvider("cmd")!.apiKey, "secret-1");
  assert.deepEqual(resolveApiKey("cmd"), { key: "secret-1", source: "settings" });
  assert.equal(readFileSync(runs, "utf-8"), "run\n", "the command ran once for every lookup");
});

test("a failing key command gives no key and names the command, never its output", () => {
  const errors: string[] = [];
  const error = console.error;
  console.error = (msg: string) => { errors.push(msg); };
  try {
    assert.equal(resolveProvider("failing")!.apiKey, "");
  } finally {
    console.error = error;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /apiKey command failed \(exit 3\): echo leaked-output; exit 3/);
  assert.equal(errors[0]!.split("leaked-output").length, 2, "the output itself is not printed");
});

test("other keys still expand $VARS", () => {
  assert.equal(resolveProvider("env")!.apiKey, "from-env");
});
