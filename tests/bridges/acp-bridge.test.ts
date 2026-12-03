/**
 * acp-bridge against a scripted ACP agent (tests/fixtures/fake-acp-agent.mjs)
 * over real stdio: connect, prompt turns, tool calls and permissions,
 * cancel, models, a crashing or dying agent, and a new session after cd.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { createCore } from "../../src/core/index.js";
import { createSettingsService } from "../../src/core/settings.js";
import type { AppConfig } from "../../src/shell/host-types.js";

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/acp-bridge/index.ts")).href;
const FAKE = path.resolve("tests/fixtures/fake-acp-agent.mjs");
const bridgeModule = await import(BRIDGE_URL) as typeof import("../../examples/extensions/acp-bridge/index.ts");

interface Loaded {
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
  events: Array<{ name: string; payload: any }>;
  /** Every message the fake agent received. */
  received(): any[];
  setCwd(dir: string): void;
  of(name: string): any[];
}

const cleanups: Array<() => void> = [];
test.afterEach(async () => {
  while (cleanups.length) cleanups.pop()!();
  await new Promise((r) => setTimeout(r, 30));
});

async function load(env: Record<string, string> = {}, opts: { context?: string } = {}): Promise<Loaded> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-bridge-test-"));
  const logFile = path.join(dir, "received.jsonl");
  const core = createCore({
    settingsService: createSettingsService({
      acp: { agents: { fake: { command: [process.execPath, FAKE], env: { FAKE_ACP_LOG: logFile, ...env } } } },
    }),
  } as unknown as AppConfig);
  const events: Loaded["events"] = [];
  core.bus.onAny((name, payload) => events.push({ name, payload }));
  const ctx = core.extensionContext({ quit: () => {} });
  let cwd = dir;
  ctx.define("cwd", () => cwd);
  if (opts.context) ctx.define("query-context:build", () => opts.context);
  bridgeModule.default(ctx);
  await core.activateBackend("fake");
  cleanups.push(() => {
    void core.handlers.call("backend:activate", "none");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // kill() runs when another backend activates; register an empty one for it.
  core.bus.emit("agent:register-backend", { name: "none", kill: () => {} });
  return {
    core, bus: core.bus, events,
    received: () => fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [],
    setCwd: (next) => { cwd = next; },
    of: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
  };
}

/** Submit and wait until the turn is over. */
async function ask(b: Loaded, query: string): Promise<void> {
  const before = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", { query });
  await waitFor(() => b.of("agent:processing-done").length > before);
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("connects on activation: identity, models for the picker, the ACP handshake", async () => {
  const b = await load();
  assert.deepEqual(b.of("agent:info").at(-1), { name: "fake", version: "9.9", provider: "fake", model: "devstral-small" });
  assert.deepEqual(b.core.handlers.call("backend:models", "fake"), [
    { id: "devstral-small", provider: "fake" }, { id: "devstral-medium", provider: "fake" },
  ]);
  assert.deepEqual(b.core.handlers.call("backend:capabilities", "fake"), {}, "enforces nothing: restricted modes are refused");
  const [init, session] = b.received();
  assert.equal(init.method, "initialize");
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.equal(session.method, "session/new");
  assert.deepEqual(session.params.mcpServers, []);
  assert.equal(b.of("ui:error").length, 0, "the agent's non-JSON stdout line is skipped");
});

test("a prompt streams text and thinking, with the shell context in front of the query", async () => {
  const b = await load({}, { context: "<shell_events>ls</shell_events>" });
  await ask(b, "hi");
  assert.deepEqual(b.of("agent:query"), [{ query: "hi" }]);
  assert.deepEqual(b.of("agent:thinking-chunk"), [{ text: "hmm" }]);
  assert.deepEqual(b.of("agent:response-chunk").map((c) => c.blocks[0].text), ["Hello ", "world"]);
  assert.deepEqual(b.of("agent:response-done"), [{ response: "Hello world" }]);
  const order = b.events.map((e) => e.name).filter((n) => n.startsWith("agent:processing") || n === "agent:response-done");
  assert.deepEqual(order, ["agent:processing-start", "agent:response-done", "agent:processing-done"]);

  await ask(b, "echo");
  assert.equal(b.of("agent:response-done").at(-1).response, "<shell_events>ls</shell_events>\n\necho");
});

test("tool calls: permission allowed once, output and edits reported", async () => {
  const b = await load();
  await ask(b, "tools");
  assert.deepEqual(b.received().find((m) => m.permission)?.permission, { outcome: { outcome: "selected", optionId: "yes" } },
    "allow_once, never a standing allow_always");
  const started = b.of("agent:tool-started");
  assert.deepEqual(started.map((s) => [s.toolCallId, s.kind, s.displayDetail, s.icon]), [
    ["t1", "execute", "$ ls -la", undefined],
    ["t2", "edit", undefined, "✎"],
  ]);
  assert.deepEqual(started[1].locations, [{ path: "/w/notes.txt", line: 3 }]);
  assert.deepEqual(b.of("agent:tool-completed").map((c) => [c.toolCallId, c.exitCode, c.rawOutput]), [
    ["t1", 0, "file-a\nfile-b"],
    ["t2", 0, "/w/notes.txt: 1 → 2 lines"],
  ]);
  assert.equal(b.of("agent:response-done").at(-1).response, "done");
});

test("Ctrl-C sends session/cancel; the turn ends and its open tools close", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "slow" });
  await waitFor(() => b.of("agent:tool-started").length > 0);
  b.bus.emit("agent:cancel-request", {} as never);
  await waitFor(() => b.of("agent:processing-done").length > 0);
  assert.ok(b.received().some((m) => m.method === "session/cancel" && m.params.sessionId === "s1"));
  assert.deepEqual(b.of("agent:tool-completed").map((c) => [c.toolCallId, c.exitCode]), [["t9", null]]);
  assert.equal(b.of("agent:error").length, 0);
});

test("models switch with session/set_model, or through a model config option", async () => {
  const b = await load();
  b.bus.emit("config:switch-model" as never, { id: "devstral-medium", provider: "fake" } as never);
  await waitFor(() => b.of("agent:info").at(-1).model === "devstral-medium");
  assert.ok(b.received().some((m) => m.method === "session/set_model" && m.params.modelId === "devstral-medium"));
  const listed = b.bus.emitPipe("config:get-models" as never, { models: [], active: null } as never) as any;
  assert.deepEqual(listed.active, { id: "devstral-medium", provider: "fake" });

  b.bus.emit("config:switch-model" as never, { id: "gpt-5", provider: "openai" } as never);
  assert.match(b.of("ui:error").at(-1).message, /fake cannot use openai models/);

  const c = await load({ FAKE_ACP_MODELS: "config" });
  assert.deepEqual((c.core.handlers.call("backend:models", "fake") as any[]).map((m) => m.id),
    ["devstral-small", "devstral-medium"], "grouped options are flattened");
  c.bus.emit("config:switch-model" as never, { id: "devstral-medium", provider: "fake" } as never);
  await waitFor(() => c.of("agent:info").at(-1).model === "devstral-medium");
  const set = c.received().find((m) => m.method === "session/set_config_option");
  assert.deepEqual(set.params, { sessionId: "s1", configId: "model-select", value: "devstral-medium" });
});

test("an agent that crashes at start: agent-sh keeps going and says why, with its stderr", async () => {
  const b = await load({ FAKE_ACP_CRASH: "1" });
  assert.match(b.of("ui:error").at(-1).message, /stopped \(exit code 1\):[\s\S]*ImportError: cannot import name 'AcpMcpServer'/);
  await ask(b, "hi");
  assert.match(b.of("agent:error").at(-1).message, /ImportError/, "each query tries again and reports it");
});

test("an agent that needs a login says so", async () => {
  const b = await load({ FAKE_ACP_AUTH: "1" });
  assert.match(b.of("ui:error").at(-1).message, /needs you to log in first.*Authentication required/);
});

test("an agent that dies mid-turn ends the turn with its reason; the next query starts it again", async () => {
  const b = await load();
  await ask(b, "die");
  assert.match(b.of("agent:error").at(-1).message, /stopped \(exit code 3\):\nboom/);
  await ask(b, "hi");
  assert.equal(b.of("agent:response-done").at(-1).response, "Hello world");
  assert.equal(b.received().filter((m) => m.method === "initialize").length, 2);
});

test("after a cd the next query opens a new session there, bringing recent commands along", async () => {
  const b = await load();
  await ask(b, "hi");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "acp-bridge-cd-"));
  cleanups.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  b.setCwd(elsewhere);
  await ask(b, "hi");
  const sessions = b.received().filter((m) => m.method === "session/new").map((m) => m.params.cwd);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1], elsewhere);
  assert.equal(b.of("agent:reset-session").length, 1, "shell-context hears of the new conversation");
  assert.match(b.of("ui:info").at(-1).message, /new session in/);
  const prompts = b.received().filter((m) => m.method === "session/prompt").map((m) => m.params.sessionId);
  assert.deepEqual(prompts, ["s1", "s2"]);
});

test("agents come from settings; without any, vibe when vibe-acp is on PATH", () => {
  const { configuredAgents } = bridgeModule;
  assert.deepEqual(configuredAgents({ agents: {
    gemini: { command: ["gemini", "--experimental-acp"], env: { KEY: "k", BAD: 1 } },
    one: { command: "one-acp" },
    broken: { command: [] },
  } }), [
    { name: "gemini", command: ["gemini", "--experimental-acp"], env: { KEY: "k" } },
    { name: "one", command: ["one-acp"], env: {} },
  ]);

  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "acp-bridge-path-"));
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = bin;
    assert.deepEqual(configuredAgents({}), []);
    fs.writeFileSync(path.join(bin, "vibe-acp"), "#!/bin/sh\n", { mode: 0o755 });
    assert.deepEqual(configuredAgents({}), [{ name: "vibe", command: ["vibe-acp"], env: {} }]);
    assert.deepEqual(configuredAgents({ agents: {} }), [], "an empty agents setting registers none");
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test("--backend vibe without the bridge points at acp-bridge", async () => {
  const { suggestBridgeFor } = await import("../../src/cli/install.js");
  assert.equal(suggestBridgeFor("vibe"), "acp-bridge");
  assert.equal(suggestBridgeFor("pi"), "pi-bridge");
});
