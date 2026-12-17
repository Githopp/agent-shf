import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

interface RunResult {
  code: number | null;
  stderr: string;
  stdout: string;
}

/** Start the interactive CLI and stop it once `until` shows in stdout (or after `ms`). */
function runCli(args: string[], extraEnv: Record<string, string>, until?: RegExp, ms = 8000): Promise<RunResult> {
  const home = mkdtempSync(join(tmpdir(), "agent-sh-test-"));
  return new Promise<RunResult>((resolve) => {
    const child = spawn("node", [CLI, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_SH_SKIP_SHELL_ENV: "1",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr!.on("data", (c) => { stderr += c.toString(); });
    child.stdout!.on("data", (c) => {
      stdout += c.toString();
      if (until?.test(stdout)) child.kill("SIGTERM");
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), ms);
    child.on("close", (code) => {
      clearTimeout(timer);
      try { rmSync(home, { recursive: true, force: true }); } catch {}
      resolve({ code, stderr, stdout });
    });
  });
}

test("inside a session agent-sh says it already runs and exits 1", async () => {
  const { code, stderr } = await runCli([], { AGENT_SH: "1" });
  assert.equal(code, 1);
  assert.match(stderr, /already running inside an agent-sh session/);
});

test("--silent inside a session exits 1 without a word", async () => {
  const { code, stderr, stdout } = await runCli(["--silent"], { AGENT_SH: "1" });
  assert.equal(code, 1);
  assert.equal(stderr, "");
  assert.equal(stdout, "");
});

// The banner is drawn before the shell starts, so the shell's first READY
// marker (OSC 9998) means the CLI is past the point where it would draw it.
const KEY = { OPENAI_API_KEY: "sk-test-not-real" };
const READY = /\x1b\]9998;[^\x07]*READY\x07/;

test("without --silent the startup banner is drawn before the shell starts", async () => {
  const { stdout } = await runCli(["--shell", "bash"], KEY, READY);
  assert.match(stdout, READY, "the shell started");
  assert.ok(stdout.indexOf("Backend:") >= 0 && stdout.indexOf("Backend:") < stdout.search(READY), stdout);
});

test("--silent starts the shell without the startup banner", async () => {
  const { stdout } = await runCli(["--silent", "--shell", "bash"], KEY, READY);
  assert.match(stdout, READY, "the shell started");
  assert.doesNotMatch(stdout, /Backend:|to ask AI|Free keys:/);
});
