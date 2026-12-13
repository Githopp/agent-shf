/** ash keeps its conversation across a turn on another backend: pressing a
 *  key pinned to claude-code and then back to ash continues where it stopped. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DRIVER = fileURLToPath(new URL("./backend-conversation-driver.ts", import.meta.url));

interface WireMessage {
  role: string;
  content: string;
}

interface DriverResult {
  requests: WireMessage[][];
}

function runDriver(): Promise<DriverResult> {
  const home = mkdtempSync(join(tmpdir(), "agent-sh-backend-conv-"));
  return new Promise<DriverResult>((resolve, reject) => {
    const child = spawn("node", ["--import", "tsx", DRIVER], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_SH_HOME: home,
        AGENT_SH_SKIP_SHELL_ENV: "1",
        OPENROUTER_API_KEY: "",
        OPENAI_API_KEY: "",
        DEEPSEEK_API_KEY: "",
        OPENAI_BASE_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += c.toString(); });
    child.stderr!.on("data", (c) => { stderr += c.toString(); });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.on("close", (code) => {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
      try {
        resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? "") as DriverResult);
      } catch (err) {
        reject(new Error(`driver output not JSON.\nexit=${code}\nstdout:\n${stdout}\nstderr:\n${stderr}\n${(err as Error).message}`));
      }
    });
  });
}

/** The request that carried `query` as its user turn. */
function requestFor(result: DriverResult, query: string): WireMessage[] {
  const found = result.requests.find((messages) =>
    messages.some((m) => m.role === "user" && m.content.includes(query)));
  assert.ok(found, `no LLM request carried "${query}": ${JSON.stringify(result.requests.map((r) => r.map((m) => `${m.role}: ${m.content.slice(0, 40)}`)))}`);
  return found!;
}

test("ash keeps its conversation while another backend answers, and a reset still empties it", async () => {
  const result = await runDriver();
  assert.equal(result.requests.length, 3, "one LLM request per query");

  const first = requestFor(result, "first question");
  assert.ok(!first.some((m) => m.role === "assistant"), "the first query starts the conversation");

  const second = requestFor(result, "second question");
  const carried = second.map((m) => `${m.role}: ${m.content}`).join("\n");
  assert.ok(carried.includes("first question"), "the second query's request carries the first query");
  assert.ok(carried.includes("answer 1"), "the second query's request carries the first answer");

  const third = requestFor(result, "third question");
  const afterReset = third.map((m) => `${m.role}: ${m.content}`).join("\n");
  assert.ok(!afterReset.includes("first question"), "a reset forgets the first query");
  assert.ok(!afterReset.includes("second question"), "a reset forgets the second query");
  assert.ok(!afterReset.includes("answer 1"), "a reset forgets the answers");
});
