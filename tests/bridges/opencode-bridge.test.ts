import { register } from "node:module";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createCore } from "../../src/core/index.js";
import type { AppConfig } from "../../src/shell/host-types.js";

register(new URL("../fixtures/opencode-sdk-mock-loader.mjs", import.meta.url));

const stubModule = await import(
  new URL("../fixtures/opencode-sdk-stub.mjs", import.meta.url).href
) as {
  __reset(): void;
  __emitEvent(event: unknown): void;
  __sessionId(): string;
  __promptCalls(): Array<{ sessionID: string; directory: string; parts: unknown[] }>;
  __abortCalls(): Array<{ sessionID: string; directory: string }>;
  __permissionReplies(): Array<{ requestID: string; reply: string }>;
};

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/opencode-bridge/index.ts")).href;

interface LoadedBridge {
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
}

async function loadBridge(): Promise<LoadedBridge> {
  stubModule.__reset();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  (ctx as { shell?: unknown }).shell = {
    compositor: { surface: () => null },
  };
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  const activate = (mod.default ?? mod.activate) as (c: typeof ctx) => void;
  activate(ctx);
  await core.activateBackend("opencode");
  // consumeEvents is void inside start(); flush so the for-await registers.
  await flush();
  return { core, bus: core.bus };
}

function collect<T>(bus: LoadedBridge["bus"], event: string): T[] {
  const buf: T[] = [];
  bus.on(event as any, (e: T) => buf.push(e));
  return buf;
}

const microtask = () => new Promise<void>((r) => setImmediate(r));

async function flush(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await microtask();
}

test("opencode-bridge registers backend 'opencode' after activate", async () => {
  const { bus } = await loadBridge();
  const { names, active } = bus.emitPipe("config:get-backends", { names: [] as string[], active: null });
  assert.ok(names.includes("opencode"), `expected backend "opencode" in ${names.join(", ")}`);
  assert.equal(active, "opencode");
});

test("opencode-bridge emits agent:info after boot", async () => {
  const infos: Array<{ name: string; version?: string }> = [];
  const core = createCore({} as AppConfig);
  core.bus.on("agent:info", (info) => { infos.push(info); });
  const ctx = core.extensionContext({ quit: () => {} });
  (ctx as { shell?: unknown }).shell = { compositor: { surface: () => null } };
  stubModule.__reset();
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default ?? mod.activate)(ctx);
  await core.activateBackend("opencode");

  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.name, "opencode");
});

test("agent:submit forwards the query to client.session.prompt", async () => {
  const { bus } = await loadBridge();
  bus.emit("agent:submit", { query: "hello opencode" });
  await flush();

  const calls = stubModule.__promptCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.sessionID, stubModule.__sessionId());
  const parts = calls[0]!.parts as Array<{ type: string; text: string }>;
  assert.equal(parts.length, 1);
  assert.equal(parts[0]!.type, "text");
  assert.equal(parts[0]!.text, "hello opencode");
});

test("message.part.delta with text kind flows to agent:response-chunk", async () => {
  const { bus } = await loadBridge();
  const chunks = collect<{ blocks: Array<{ type: string; text: string }> }>(bus, "agent:response-chunk");

  stubModule.__emitEvent({
    type: "message.part.updated",
    properties: { part: { id: "p1", type: "text" } },
  });
  stubModule.__emitEvent({
    type: "message.part.delta",
    properties: { partID: "p1", delta: "hello" },
  });
  stubModule.__emitEvent({
    type: "message.part.delta",
    properties: { partID: "p1", delta: " world" },
  });
  await flush();

  const text = chunks.flatMap((c) => c.blocks.map((b) => b.text)).join("");
  assert.equal(text, "hello world");
});

test("message.part.delta with reasoning kind flows to agent:thinking-chunk", async () => {
  const { bus } = await loadBridge();
  const thinks = collect<{ text: string }>(bus, "agent:thinking-chunk");

  stubModule.__emitEvent({
    type: "message.part.updated",
    properties: { part: { id: "r1", type: "reasoning" } },
  });
  stubModule.__emitEvent({
    type: "message.part.delta",
    properties: { partID: "r1", delta: "let me think" },
  });
  await flush();

  assert.deepEqual(thinks.map((t) => t.text), ["let me think"]);
});

test("tool part updates flow to agent:tool-started + agent:tool-completed", async () => {
  const { bus } = await loadBridge();
  const started = collect<{ title: string; toolCallId: string; kind: string }>(bus, "agent:tool-started");
  const completed = collect<{ toolCallId: string; exitCode: number; kind: string }>(bus, "agent:tool-completed");

  stubModule.__emitEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: "t1",
        type: "tool",
        callID: "call-1",
        tool: "bash",
        state: { status: "running", input: { command: "ls" } },
      },
    },
  });
  stubModule.__emitEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: "t1",
        type: "tool",
        callID: "call-1",
        tool: "bash",
        state: { status: "completed", input: { command: "ls" }, output: "file.txt\n" },
      },
    },
  });
  await flush();

  assert.equal(started.length, 1);
  assert.equal(started[0]!.title, "bash");
  assert.equal(started[0]!.toolCallId, "call-1");
  assert.equal(started[0]!.kind, "execute");
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.toolCallId, "call-1");
  assert.equal(completed[0]!.exitCode, 0);
});

test("session.error flows to agent:error", async () => {
  const { bus } = await loadBridge();
  const errors = collect<{ message: string }>(bus, "agent:error");

  stubModule.__emitEvent({
    type: "session.error",
    properties: { error: { message: "boom" } },
  });
  await flush();

  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.message, "boom");
});

test("agent:cancel-request triggers client.session.abort", async () => {
  const { bus } = await loadBridge();
  const before = stubModule.__abortCalls().length;
  bus.emit("agent:cancel-request" as any, {});
  await flush();
  const after = stubModule.__abortCalls();
  assert.equal(after.length, before + 1);
  assert.equal(after[before]!.sessionID, stubModule.__sessionId());
});

test("permission.asked without a shell host replies reject + emits ui:error", async () => {
  stubModule.__reset();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default ?? mod.activate)(ctx);
  await core.activateBackend("opencode");
  await flush();

  const uiErrors: Array<{ message: string }> = [];
  core.bus.on("ui:error", (e) => uiErrors.push(e));

  stubModule.__emitEvent({
    type: "permission.asked",
    properties: {
      id: "req-42",
      permission: "bash",
      patterns: ["echo test"],
      metadata: {},
      always: [],
    },
  });
  await flush();

  const replies = stubModule.__permissionReplies();
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.requestID, "req-42");
  assert.equal(replies[0]!.reply, "reject");
  assert.equal(uiErrors.length, 1);
  assert.match(uiErrors[0]!.message, /no shell host/);
});

test("j and r: opencode's server restarts in a jail (r: the project read-only) and back, told each time", async () => {
  const { core, bus } = await loadBridge();
  const spawns: any[] = [];
  core.handlers.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
  core.handlers.define("sandbox:jail-instructions", (req: any) =>
    ({ text: req.readOnlyProject ? "# Read-only mode (a jail)" : "# Jailed mode", web: false }));
  core.handlers.define("sandbox:jail-spawn", (req: any) => {
    spawns.push(req);
    // Not a jail: a stand-in that says it is up (the stub client answers).
    return {
      file: process.execPath,
      args: ["-e", "console.log('opencode server listening on http://127.0.0.1:1'); setInterval(() => {}, 1000)"],
      env: { PATH: process.env.PATH ?? "" },
      ingress: async () => ({ url: "http://jail.local", close() {} }),
      check: () => ({ note: "" }),
      done: () => ({ note: "" }),
    };
  });
  const infos = collect<{ message: string }>(bus, "ui:info");
  const errors = collect<{ message: string }>(bus, "agent:error");
  const done = collect(bus, "agent:processing-done");
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out; errors: ${JSON.stringify(errors)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  /** One turn: what opencode was sent. */
  const turn = async (e: object): Promise<string> => {
    const n = stubModule.__promptCalls().length;
    const d = done.length;
    bus.emit("agent:submit", e as never);
    await waitFor(() => stubModule.__promptCalls().length > n);
    stubModule.__emitEvent({ type: "session.idle", properties: {} });
    await waitFor(() => done.length > d);
    return (stubModule.__promptCalls().at(-1)!.parts as Array<{ text: string }>)[0]!.text;
  };
  try {
    assert.deepEqual({ ...core.handlers.call("backend:capabilities", "opencode") as object }, { jail: true, readOnly: true });

    assert.equal(await turn({ query: "q1", jail: { web: false } }), "<agent-sh>\n# Jailed mode\n</agent-sh>\n\nq1");
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].readOnlyProject, false);
    assert.ok(infos.some((i) => /opencode: restarting in a jail$/.test(i.message.replace(/\)$/, ""))));
    assert.equal(await turn({ query: "q2", jail: { web: false } }), "q2", "the same jail: told once, no restart");
    assert.equal(spawns.length, 1);

    assert.equal(await turn({ query: "q3", readOnly: true, jail: { web: false } }), "<agent-sh>\n# Read-only mode (a jail)\n</agent-sh>\n\nq3");
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].readOnlyProject, true);
    assert.ok(infos.some((i) => /opencode: restarting in a jail, the project read-only/.test(i.message)));

    assert.match(await turn({ query: "q4" }), /^<agent-sh>\nYou no longer run in a jail/);
    assert.equal(spawns.length, 2, "plain: the SDK's own server");
    assert.deepEqual(errors, []);
  } finally {
    void core.handlers.call("backend:activate", "none");
  }
});
