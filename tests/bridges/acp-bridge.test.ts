/**
 * acp-bridge against a scripted ACP agent (tests/fixtures/fake-acp-agent.mjs)
 * over real stdio: connect, prompt turns, tool calls and permissions,
 * cancel, models, a crashing or dying agent, and a new session after cd.
 */
import "../fixtures/jail-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { createCore } from "../../src/core/index.js";
import { createSettingsService } from "../../src/core/settings.js";
import type { AppConfig } from "../../src/shell/host-types.js";
import { getJailTools } from "../../src/agent/jail.js";
import { jailInstructionsFor, jailSpawn } from "../../src/agent/jail-harness.js";

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/acp-bridge/index.ts")).href;
const FAKE = path.resolve("tests/fixtures/fake-acp-agent.mjs");
const bridgeModule = await import(BRIDGE_URL) as typeof import("../../examples/extensions/acp-bridge/index.ts");

interface Loaded {
  /** The shell's directory at the start (and the agent's log). */
  dir: string;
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

async function load(env: Record<string, string> = {}, opts: { context?: string; jail?: boolean } = {}): Promise<Loaded> {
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
  if (opts.jail) {
    // The host's handlers (src/agent/index.ts), as agent-sh defines them.
    ctx.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
    ctx.define("sandbox:jail-spawn", (req: any) => jailSpawn(req));
    ctx.define("sandbox:jail-instructions", (req: any) => jailInstructionsFor(req));
  }
  bridgeModule.default(ctx);
  await core.activateBackend("fake");
  cleanups.push(() => {
    void core.handlers.call("backend:activate", "none");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // kill() runs when another backend activates; register an empty one for it.
  core.bus.emit("agent:register-backend", { name: "none", kill: () => {} });
  return {
    dir, core, bus: core.bus, events,
    received: () => fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [],
    setCwd: (next) => { cwd = next; },
    of: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
  };
}

/** Submit and wait until the turn is over. */
async function ask(b: Loaded, query: string | Record<string, unknown>): Promise<void> {
  const before = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", (typeof query === "string" ? { query } : query) as never);
  await waitFor(() => b.of("agent:processing-done").length > before);
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** What the fake agent got from its `n`-th process (1: after the first restart). */
function sinceProcess(b: Loaded, n = 1): any[] {
  const all = b.received();
  let seen = 0;
  const at = all.findIndex((m) => m.method === "initialize" && ++seen === n + 1);
  return at === -1 ? [] : all.slice(at + 1);
}

/** Another backend takes over and this one comes back, as /backend does. */
async function awayAndBack(b: Loaded): Promise<void> {
  await b.core.activateBackend("none");
  await b.core.activateBackend("fake");
}

test("connects on activation: identity, models for the picker, the ACP handshake", async () => {
  const b = await load();
  assert.deepEqual(b.of("agent:info").at(-1), { name: "fake", version: "9.9", provider: "fake", model: "devstral-small" });
  assert.deepEqual(b.core.handlers.call("backend:models", "fake"), [
    { id: "devstral-small", provider: "fake" }, { id: "devstral-medium", provider: "fake" },
  ]);
  assert.deepEqual({ ...b.core.handlers.call("backend:capabilities", "fake") as object }, { jail: false, readOnly: false },
    "enforces nothing (restricted modes are refused), and no jail on a host that cannot build one");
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

test("the submit's conversation options reach query-context:build", async () => {
  const b = await load();
  let received: unknown;
  b.core.handlers.define("query-context:build", (options: unknown) => {
    received = options;
    return "";
  });
  const submit = { query: "hi", key: ">", history: false, share: false };
  await ask(b, submit);
  assert.deepEqual(received, submit);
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
  assert.deepEqual(b.of("agent:reset-session"), [{ reason: "folder" }], "shell-context hears why the conversation changed");
  assert.match(b.of("ui:info").at(-1).message, /new session in/);
  const prompts = b.received().filter((m) => m.method === "session/prompt").map((m) => m.params.sessionId);
  assert.deepEqual(prompts, ["s1", "s2"]);
});

test("another backend and back in the same folder: the conversation is loaded, not started anew", async () => {
  const b = await load({ FAKE_ACP_LOAD: "1" });
  await ask(b, "hi");
  assert.equal(b.received().find((m) => m.method === "session/new").params.cwd, b.dir);

  await awayAndBack(b);
  await ask(b, "hi");

  assert.equal(b.received().filter((m) => m.method === "initialize").length, 2, "the agent was restarted");
  const again = sinceProcess(b);
  assert.equal(again.filter((m) => m.method === "session/new").length, 0, "no new session in the same folder");
  assert.deepEqual(again.filter((m) => m.method === "session/load").map((m) => m.params),
    [{ sessionId: "s1", cwd: b.dir, mcpServers: [] }]);
  assert.deepEqual(again.filter((m) => m.method === "session/prompt").map((m) => m.params.sessionId), ["s1"],
    "the second query goes on in the first session");
  assert.equal(b.of("agent:response-done").at(-1).response, "Hello world");
  assert.deepEqual(b.of("agent:error"), []);
});

test("back in another folder: a new session there, the one from before is not loaded", async () => {
  const b = await load({ FAKE_ACP_LOAD: "1" });
  await ask(b, "hi");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "acp-bridge-switch-"));
  cleanups.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  b.setCwd(elsewhere);

  await awayAndBack(b);
  await ask(b, "hi");

  const again = sinceProcess(b);
  assert.deepEqual(again.filter((m) => m.method === "session/new").map((m) => m.params.cwd), [elsewhere]);
  assert.equal(again.filter((m) => m.method === "session/load").length, 0, "a session cannot move");
  assert.equal(again.filter((m) => m.method === "session/prompt").length, 1);
  assert.equal(b.of("agent:response-done").at(-1).response, "Hello world");
});

test("an agent that cannot load sessions opens a new one when this backend comes back", async () => {
  const b = await load(); // no FAKE_ACP_LOAD: initialize reports loadSession false
  await ask(b, "hi");

  await awayAndBack(b);
  await ask(b, "hi");

  const again = sinceProcess(b);
  assert.equal(again.filter((m) => m.method === "session/load").length, 0);
  assert.deepEqual(again.filter((m) => m.method === "session/new").map((m) => m.params.cwd), [b.dir],
    "nothing to load: a new session instead");
  assert.equal(b.of("agent:response-done").at(-1).response, "Hello world");
  assert.deepEqual(b.of("agent:error"), []);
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

const noJail = getJailTools() === null ? "no usable bubblewrap here" : false;

test("j: the agent's process runs in the jail, is told so once, and keeps its session across a restart", { skip: noJail }, async () => {
  const b = await load({ FAKE_ACP_LOAD: "1" }, { jail: true });
  assert.deepEqual({ ...b.core.handlers.call("backend:capabilities", "fake") as object }, { jail: true, readOnly: true });
  await ask(b, "echo");
  assert.equal(b.of("agent:response-done").at(-1).response, "echo", "plain: no jail note");

  // Jailed: a restart in the jail, the session loaded there, the jail described once.
  const probe = `/tmp/acp-jail-probe-${process.pid}`;
  b.bus.emit("agent:submit", { query: "echo", jail: { web: false } } as never);
  await waitFor(() => b.of("agent:processing-done").length >= 2);
  const said = b.of("agent:response-done").at(-1).response as string;
  assert.match(said, /^<agent-sh>\n# Jailed mode\n/);
  assert.match(said, /There is no network/);
  assert.match(said, /give the user the command to run/, "no suggest_command over ACP");
  assert.ok(b.of("ui:info").some((i) => /fake: restarting in a jail/.test(i.message)));
  const methods = b.received().map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.filter((m) => m === "initialize" || m.startsWith("session/") && m !== "session/prompt"),
    ["initialize", "session/new", "initialize", "session/load"]);
  assert.equal(b.received().find((m) => m.method === "session/load").params.sessionId, "s1");
  assert.equal(b.of("agent:response-chunk").filter((c) => c.blocks[0].text === "(replayed)").length, 0,
    "the replay of the loaded session is not shown again");

  const before = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", { query: `shell: echo in > here.txt; echo out > ${probe}; grep -c : /proc/net/dev; ls -A "$HOME"`, jail: { web: false } } as never);
  await waitFor(() => b.of("agent:processing-done").length > before);
  const out = b.of("agent:response-done").at(-1).response as string;
  assert.doesNotMatch(out, /<agent-sh>/, "told once per session");
  assert.match(out, /^1$/m, "web off: loopback only");
  assert.equal(fs.existsSync(probe), false, "its /tmp is the jail's own");
  assert.equal(fs.readFileSync(path.join(b.dir, "here.txt"), "utf8"), "in\n", "the project is writable");
  assert.doesNotMatch(out, /received\.jsonl\n[\s\S]*\.agent-sh/, "an empty home");
  assert.equal(b.of("agent:error").length, 0);

  // Read-only (r): the same jail with the project read-only, and told so.
  let m = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", { query: "echo", readOnly: true, jail: { web: false } } as never);
  await waitFor(() => b.of("agent:processing-done").length > m);
  assert.deepEqual(b.of("agent:error"), []);
  assert.match(b.of("agent:response-done").at(-1).response, /^<agent-sh>\n# Read-only mode \(a jail\)\n/);
  assert.ok(b.of("ui:info").some((i) => /fake: restarting in a jail, the project read-only/.test(i.message)));
  m = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", { query: "shell: echo again > here.txt || echo refused; cat here.txt", readOnly: true, jail: { web: false } } as never);
  await waitFor(() => b.of("agent:processing-done").length > m);
  const ro = b.of("agent:response-done").at(-1).response as string;
  assert.match(ro, /^refused$/m);
  assert.match(ro, /^in$/m);
  assert.equal(fs.readFileSync(path.join(b.dir, "here.txt"), "utf8"), "in\n");

  // Out of the jail again: restarted plain, and told the jail is gone.
  const n = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", { query: "echo" });
  await waitFor(() => b.of("agent:processing-done").length > n);
  assert.match(b.of("agent:response-done").at(-1).response, /^<agent-sh>\nYou no longer run in a jail/);
  assert.ok(b.of("ui:info").some((i) => /fake: restarting outside the jail/.test(i.message)));
});
