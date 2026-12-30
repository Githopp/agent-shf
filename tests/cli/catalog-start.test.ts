/** Starting with a provider that knows its models only from its server (a local
 *  Ollama, OPENAI_BASE_URL): the start waits for the list, but not for ever. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI } from "./fake-llm.js";

/** A model server. `list` answers after `delayMs`; Infinity never answers. */
async function modelServer(delayMs: number, models: string[]) {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const json = (value: unknown): void => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value)); };
      if (req.url === "/v1/chat/completions") {
        asked.push(JSON.parse(body).model);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (!Number.isFinite(delayMs)) return;
      setTimeout(() => {
        if (req.url === "/v1/models") json({ data: models.map((id) => ({ id })) });
        else if (req.url === "/api/tags") json({ models: models.map((name) => ({ name })) });
        else json({ model_info: {} });
      }, delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

function ask(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const home = mkdtempSync(join(tmpdir(), "agent-sh-catalog-start-"));
  const begin = Date.now();
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, "-p", "say hello", ...args], {
      cwd: home,
      // Port 9 answers nothing: a real Ollama on this machine must not help.
      env: {
        PATH: process.env.PATH, HOME: home, AGENT_SH_HOME: join(home, ".agent-sh"), AGENT_SH_SKIP_SHELL_ENV: "1",
        OLLAMA_HOST: "http://127.0.0.1:9", ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += c; });
    child.stderr!.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
      resolve({ code, stdout, stderr, ms: Date.now() - begin });
    });
  });
}

test("OPENAI_BASE_URL alone: the start waits for the server's model list", async () => {
  const server = await modelServer(700, ["qwen3", "gemma4"]);
  try {
    const first = await ask([], { OPENAI_BASE_URL: `${server.url}/v1` });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), "hello");
    const named = await ask(["--model", "gemma4"], { OPENAI_BASE_URL: `${server.url}/v1` });
    assert.equal(named.code, 0, named.stderr);
    assert.deepEqual(server.asked, ["qwen3", "gemma4"], "the server's first model, then the one asked for");
  } finally { server.close(); }
});

test("--provider ollama: the start waits for the models it has", async () => {
  const server = await modelServer(300, ["qwen3"]);
  try {
    const r = await ask(["--provider", "ollama"], { OLLAMA_HOST: server.url });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(server.asked, ["qwen3"]);
  } finally { server.close(); }
});

test("a server that never answers holds the start up for a few seconds only", async () => {
  const server = await modelServer(Infinity, []);
  try {
    const r = await ask([], { OPENAI_BASE_URL: `${server.url}/v1` });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no agent backend available/);
    assert.ok(r.ms < 12_000, `ended after ${r.ms} ms`);
  } finally { server.close(); }
});

test("a provider that has its model already does not wait for another one's list", async () => {
  const chat = await modelServer(0, ["qwen3"]);
  const silent = await modelServer(Infinity, []);
  try {
    const r = await ask(["--provider", "openai-compatible", "--model", "qwen3"], { OPENAI_BASE_URL: `${chat.url}/v1`, OLLAMA_HOST: silent.url });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.ms < 4500, `took ${r.ms} ms`);
  } finally { chat.close(); silent.close(); }
});
