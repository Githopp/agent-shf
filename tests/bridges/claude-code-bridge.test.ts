import { register } from "node:module";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createCore } from "../../src/core/index.js";
import type { AppConfig } from "../../src/shell/host-types.js";

register(new URL("../fixtures/claude-sdk-mock-loader.mjs", import.meta.url));

const stubModule = await import(
  new URL("../fixtures/claude-sdk-stub.mjs", import.meta.url).href
) as {
  __reset(): void;
  __queryCalls(): Array<{ prompt: string; options: Record<string, unknown> }>;
  __pushMessage(msg: unknown): void;
  __endQuery(): void;
  __wasInterrupted(): boolean;
};

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/claude-code-bridge/index.ts")).href;

interface LoadedBridge {
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
}

const microtask = () => new Promise<void>((r) => setImmediate(r));
async function flush(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await microtask();
}

async function loadBridge(): Promise<LoadedBridge> {
  stubModule.__reset();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  const activate = (mod.default ?? mod.activate) as (c: typeof ctx) => void;
  activate(ctx);
  await core.activateBackend("claude-code");
  return { core, bus: core.bus };
}

function collect<T>(bus: LoadedBridge["bus"], event: string): T[] {
  const buf: T[] = [];
  bus.on(event as any, (e: T) => buf.push(e));
  return buf;
}

test("claude-code-bridge registers backend 'claude-code' after activate", async () => {
  const { bus } = await loadBridge();
  const { names, active } = bus.emitPipe("config:get-backends", { names: [] as string[], active: null });
  assert.ok(names.includes("claude-code"), `expected backend "claude-code" in ${names.join(", ")}`);
  assert.equal(active, "claude-code");
});

test("claude-code-bridge emits agent:info after boot", async () => {
  const infos: Array<{ name: string; version?: string }> = [];
  const core = createCore({} as AppConfig);
  core.bus.on("agent:info", (info) => { infos.push(info); });
  const ctx = core.extensionContext({ quit: () => {} });
  stubModule.__reset();
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default ?? mod.activate)(ctx);
  await core.activateBackend("claude-code");

  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.name, "claude-code");
  assert.equal(infos[0]!.version, "1.0");
});

test("agent:submit calls query() with the user prompt and standard options", async () => {
  const { bus } = await loadBridge();
  bus.emit("agent:submit", { query: "do the thing" });
  await flush();

  const calls = stubModule.__queryCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.prompt, "do the thing");
  const opts = calls[0]!.options as { allowedTools: string[]; permissionMode: string; includePartialMessages: boolean };
  assert.deepEqual(opts.allowedTools, ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "mcp__agent-sh__suggest_command"]);
  assert.equal(opts.permissionMode, "acceptEdits");
  assert.equal(opts.includePartialMessages, true);
});

test("text_delta stream events flow to agent:response-chunk", async () => {
  const { bus } = await loadBridge();
  const chunks = collect<{ blocks: Array<{ type: string; text: string }> }>(bus, "agent:response-chunk");

  bus.emit("agent:submit", { query: "hello" });
  await flush();

  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    },
  });
  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: " world" },
    },
  });
  stubModule.__endQuery();
  await flush();

  const text = chunks.flatMap((c) => c.blocks.map((b) => b.text)).join("");
  assert.equal(text, "hello world");
});

test("thinking_delta stream events flow to agent:thinking-chunk", async () => {
  const { bus } = await loadBridge();
  const thinks = collect<{ text: string }>(bus, "agent:thinking-chunk");

  bus.emit("agent:submit", { query: "ponder" });
  await flush();

  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "considering" },
    },
  });
  stubModule.__endQuery();
  await flush();

  assert.deepEqual(thinks.map((t) => t.text), ["considering"]);
});

test("tool_use streamed via content_block_* events flows to agent:tool-started", async () => {
  const { bus } = await loadBridge();
  const started = collect<{ title: string; toolCallId: string; kind: string }>(bus, "agent:tool-started");

  bus.emit("agent:submit", { query: "list files" });
  await flush();

  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "tool-1", name: "Bash" },
    },
  });
  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "{\"command\":\"ls\"}" },
    },
  });
  stubModule.__pushMessage({
    type: "stream_event",
    event: { type: "content_block_stop", index: 0 },
  });
  stubModule.__endQuery();
  await flush();

  assert.equal(started.length, 1);
  assert.equal(started[0]!.title, "Bash");
  assert.equal(started[0]!.toolCallId, "tool-1");
  assert.equal(started[0]!.kind, "execute");
});

test("tool_result user message flows to agent:tool-completed", async () => {
  const { bus } = await loadBridge();
  const completed = collect<{ toolCallId: string; exitCode: number }>(bus, "agent:tool-completed");

  bus.emit("agent:submit", { query: "run ls" });
  await flush();

  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "tool-1", name: "Bash" },
    },
  });
  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "{\"command\":\"ls\"}" },
    },
  });
  stubModule.__pushMessage({
    type: "stream_event",
    event: { type: "content_block_stop", index: 0 },
  });
  stubModule.__pushMessage({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-1",
          is_error: false,
          content: "file1.txt\nfile2.txt\n",
        },
      ],
    },
  });
  stubModule.__endQuery();
  await flush();

  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.toolCallId, "tool-1");
  assert.equal(completed[0]!.exitCode, 0);
});

test("agent:cancel-request calls .interrupt() on the active query", async () => {
  const { bus } = await loadBridge();
  bus.emit("agent:submit", { query: "long task" });
  await flush();
  assert.equal(stubModule.__wasInterrupted(), false);

  bus.emit("agent:cancel-request" as any, {});
  await flush();

  assert.equal(stubModule.__wasInterrupted(), true);
});

test("iterator end fires agent:response-done with accumulated text", async () => {
  const { bus } = await loadBridge();
  const dones = collect<{ response: string }>(bus, "agent:response-done");
  const procDones = collect<unknown>(bus, "agent:processing-done");

  bus.emit("agent:submit", { query: "say hi" });
  await flush();

  stubModule.__pushMessage({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hi there" },
    },
  });
  stubModule.__endQuery();
  await flush();

  assert.equal(dones.length, 1);
  assert.equal(dones[0]!.response, "hi there");
  assert.equal(procDones.length, 1);
});

// ── Agent-mode restrictions ─────────────────────────────────────────

type HookResult = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: Record<string, unknown> } };
type RestrictedOptions = {
  tools: string[];
  allowedTools: string[];
  permissionMode: string;
  settingSources: string[];
  strictMcpConfig: boolean;
  systemPrompt: string | { append: string };
  hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<HookResult>> }> };
};

async function submitAndGetOptions(bus: LoadedBridge["bus"], payload: Record<string, unknown>): Promise<RestrictedOptions> {
  bus.emit("agent:submit", payload as never);
  await flush();
  const calls = stubModule.__queryCalls();
  stubModule.__endQuery();
  await flush();
  return calls.at(-1)!.options as unknown as RestrictedOptions;
}

test("claude-code declares the restrictions it enforces", async () => {
  const { core } = await loadBridge();
  const active = core.handlers.call("backend:active") as { name: string; capabilities: Record<string, boolean> };
  assert.deepEqual(active, {
    name: "claude-code",
    capabilities: { readOnly: true, terminalOnly: true, systemPrompt: true, jail: false },
  }, "no jail on a host that cannot build one");
  core.handlers.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
  assert.equal((core.handlers.call("backend:capabilities", "claude-code") as { jail: boolean }).jail, true);
});

test("j: Claude Code's process starts in the host's jail, asks nothing there, and says what the jail did after the answer", async () => {
  const { core, bus } = await loadBridge();
  const spawns: Array<Record<string, unknown>> = [];
  core.handlers.define("sandbox:jail-instructions", (req: { jail: { web?: boolean } }) =>
    ({ text: "# Jailed mode\n(the jail)", web: req.jail.web !== false }));
  core.handlers.define("sandbox:jail-spawn", (req: Record<string, unknown>) => {
    spawns.push(req);
    return {
      file: "/bin/sh", args: ["-c", "cat >/dev/null"], env: { PATH: process.env.PATH ?? "" },
      done: () => ({ moved: [".mcp.json"], denied: [], note: "[jail: .mcp.json moved]" }),
    };
  });
  const infos = collect<{ message: string }>(bus, "ui:info");
  const order: string[] = [];
  bus.on("ui:info", () => order.push("info"));
  bus.on("agent:processing-done", () => order.push("done"));

  bus.emit("agent:submit", { query: "build it", jail: { web: false } } as never);
  await flush();
  const opts = stubModule.__queryCalls().at(-1)!.options as Record<string, any>;
  assert.equal(opts.permissionMode, "bypassPermissions");
  assert.equal(opts.allowDangerouslySkipPermissions, true);
  assert.deepEqual(opts.disallowedTools, ["WebSearch", "WebFetch"], "web off: no web tools (WebSearch runs on Anthropic's side)");
  assert.match(opts.systemPrompt.append, /# Jailed mode\n\(the jail\)/);

  const child = opts.spawnClaudeCodeProcess({
    command: "/x/claude", args: ["--output-format", "stream-json"], cwd: "/", env: { CLAUDE_X: "1" }, signal: new AbortController().signal,
  });
  assert.deepEqual(spawns, [{
    argv: ["/x/claude", "--output-format", "stream-json"], cwd: "/", env: { CLAUDE_X: "1" }, harness: "claude-code", jail: { web: false },
  }]);
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  stubModule.__endQuery();
  await flush(20);
  assert.deepEqual(infos.map((i) => i.message), ["[jail: .mcp.json moved]"]);
  assert.deepEqual(order, ["info", "done"], "the note comes after the answer, before the prompt returns");

  const webOn = await submitAndGetOptions(bus, { query: "q", jail: { web: true } });
  assert.equal((webOn as any).disallowedTools, undefined);
  const plain = await submitAndGetOptions(bus, { query: "q" });
  assert.equal(plain.permissionMode, "acceptEdits", "outside the jail: as before");
  assert.equal((plain as any).spawnClaudeCodeProcess, undefined);
});

test("a read-only run keeps only read tools and runs Bash through the host's sandbox argv", async () => {
  const { core, bus } = await loadBridge();
  core.handlers.define("sandbox:read-only-argv", (cmd: string) => ["bwrap", "--ro-bind", "/", "/", "--", "bash", "-c", cmd]);
  const opts = await submitAndGetOptions(bus, { query: "inspect", readOnly: true });

  assert.deepEqual(opts.tools, ["Read", "Glob", "Grep", "Bash"]);
  assert.equal(opts.permissionMode, "dontAsk");
  assert.deepEqual(opts.settingSources, []);
  assert.equal(opts.strictMcpConfig, true);

  const guard = opts.hooks.PreToolUse[0]!.hooks[0]!;
  const bash = await guard({ tool_name: "Bash", tool_input: { command: "touch x; echo 'hi'" } });
  assert.equal(bash.hookSpecificOutput?.permissionDecision, "allow");
  assert.equal(bash.hookSpecificOutput?.updatedInput?.command, `bwrap --ro-bind / / -- bash -c 'touch x; echo '\\''hi'\\'''`);

  for (const name of ["Write", "Edit", "NotebookEdit", "WebFetch", "Task", "mcp__other__tool"]) {
    const out = await guard({ tool_name: name, tool_input: {} });
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", `${name} must be denied`);
  }
  const read = await guard({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } });
  assert.equal(read.hookSpecificOutput?.permissionDecision, "allow");
});

test("without a sandbox a read-only run has no Bash at all", async () => {
  const { core, bus } = await loadBridge();
  core.handlers.define("sandbox:read-only-argv", () => null);
  const opts = await submitAndGetOptions(bus, { query: "inspect", readOnly: true });
  assert.deepEqual(opts.tools, ["Read", "Glob", "Grep"]);
  const out = await opts.hooks.PreToolUse[0]!.hooks[0]!({ tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
});

test("a terminal-only run has no built-in tools, only suggest_command", async () => {
  const { bus } = await loadBridge();
  const opts = await submitAndGetOptions(bus, { query: "why did that fail", terminalOnly: true });
  assert.deepEqual(opts.tools, []);
  assert.deepEqual(opts.allowedTools, ["mcp__agent-sh__suggest_command"]);
  assert.match((opts.systemPrompt as { append: string }).append, /Terminal-only mode/);
});

test("mode system prompts append to, or replace, Claude Code's", async () => {
  const { bus } = await loadBridge();
  const appended = await submitAndGetOptions(bus, { query: "q", systemPrompt: { text: "Explain every flag.", mode: "append" } });
  assert.match((appended.systemPrompt as { append: string }).append, /Explain every flag\./);
  const replaced = await submitAndGetOptions(bus, { query: "q", systemPrompt: { text: "Only this.", mode: "replace" } });
  assert.equal(replaced.systemPrompt, "Only this.");
});

test("config:switch-model sets the model for the next query and announces it", async () => {
  const { bus } = await loadBridge();
  const infos = collect<{ name: string; model?: string }>(bus, "agent:info");
  bus.emit("config:switch-model", { id: "opus", provider: "", persist: false });
  assert.deepEqual(infos.at(-1), { name: "claude-code", version: "1.0", provider: "claude-code", model: "opus" });
  const opts = await submitAndGetOptions(bus, { query: "q" }) as unknown as { model?: string };
  assert.equal(opts.model, "opus");

  const errors = collect<{ message: string }>(bus, "ui:error");
  bus.emit("config:switch-model", { id: "qwen", provider: "strata" });
  assert.match(errors[0]!.message, /cannot use strata models/);
});

test("backend:models lists claude-code's models before it was ever activated", async () => {
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  stubModule.__reset();
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default ?? mod.activate)(ctx);
  const listed = core.handlers.call("backend:models", "claude-code") as Array<{ id: string; provider: string }>;
  assert.ok(listed.length > 0);
  assert.ok(listed.every((m) => m.provider === "claude-code"));
  assert.deepEqual(core.handlers.call("backend:models", "nope"), []);
});

test("going back to a prompt resumes a fork of the session just before it; the first prompt starts afresh", async () => {
  const { bus } = await loadBridge();
  const turn = async (query: string, uuid: string) => {
    bus.emit("agent:submit", { query });
    await flush();
    stubModule.__pushMessage({ type: "assistant", uuid, session_id: "s1", message: { content: [{ type: "text", text: "ok" }] } });
    stubModule.__pushMessage({ type: "result", session_id: "s1" });
    stubModule.__endQuery();
    await flush();
  };
  await turn("first", "u1");
  await turn("second", "u2");
  await turn("third", "u3");

  const prompts = () => bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
  assert.deepEqual(prompts().map((p) => p.text), ["first", "second", "third"]);

  bus.emit("agent:rewind", { id: prompts()[2]!.id });
  assert.deepEqual(prompts().map((p) => p.text), ["first", "second"]);
  bus.emit("agent:submit", { query: "third, again" });
  await flush();
  const options = stubModule.__queryCalls().at(-1)!.options;
  assert.equal(options.resume, "s1");
  assert.equal(options.resumeSessionAt, "u2", "the last entry of the turn kept");
  assert.equal(options.forkSession, true, "the old transcript stays as it was");
  stubModule.__endQuery();
  await flush();

  bus.emit("agent:rewind", { id: prompts()[0]!.id });
  assert.deepEqual(prompts(), []);
  bus.emit("agent:submit", { query: "first, again" });
  await flush();
  const fresh = stubModule.__queryCalls().at(-1)!.options;
  assert.equal(fresh.resume, undefined, "a fresh session");
  assert.equal(fresh.resumeSessionAt, undefined);
  stubModule.__endQuery();
  await flush();
});
