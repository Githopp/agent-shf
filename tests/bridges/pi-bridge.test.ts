import { register } from "node:module";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createCore } from "../../src/core/index.js";
import type { AppConfig } from "../../src/shell/host-types.js";

register(new URL("../fixtures/pi-sdk-mock-loader.mjs", import.meta.url));

const stubModule = await import(
  new URL("../fixtures/pi-sdk-stub.mjs", import.meta.url).href
) as {
  __reset(): void;
  __emit(event: unknown): void;
  __promptCalls(): string[];
  __followUpCalls(): string[];
  __abortCalls(): number[];
  __setModelCalls(): Array<{ id: string; provider: string }>;
  __navigateCalls(): string[];
  __loadExtensions(): Promise<{
    handlers: Array<(event: any) => any>;
    tools: Array<{ name: string; execute(id: string, params: any): Promise<any> }>;
  }>;
};

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/pi-bridge/index.ts")).href;

interface LoadedBridge {
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
}

async function loadBridge(): Promise<LoadedBridge> {
  stubModule.__reset();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  const activate = (mod.default ?? mod.activate) as (c: typeof ctx) => void;
  activate(ctx);
  await core.activateBackend("pi");
  return { core, bus: core.bus };
}

function collect<T>(bus: LoadedBridge["bus"], event: string): T[] {
  const buf: T[] = [];
  bus.on(event as any, (e: T) => buf.push(e));
  return buf;
}

test("pi-bridge registers backend 'pi' after activate", async () => {
  const { bus } = await loadBridge();
  const { names, active } = bus.emitPipe("config:get-backends", { names: [] as string[], active: null });
  assert.ok(names.includes("pi"), `expected backend "pi" in ${names.join(", ")}`);
  assert.equal(active, "pi");
});

test("pi-bridge surfaces model info via agent:info after boot", async () => {
  const infos: Array<{ name: string; model?: string }> = [];
  const core = createCore({} as AppConfig);
  core.bus.on("agent:info", (info) => { infos.push(info); });
  const ctx = core.extensionContext({ quit: () => {} });
  stubModule.__reset();
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default ?? mod.activate)(ctx);
  await core.activateBackend("pi");

  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.name, "pi");
  assert.equal(infos[0]!.model, "stub/stub-model");
});

test("agent:submit forwards the query to session.prompt", async () => {
  const { bus } = await loadBridge();
  bus.emit("agent:submit", { query: "hello pi" });
  await new Promise((r) => setImmediate(r));
  const calls = stubModule.__promptCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], "hello pi");
});

test("text_delta events flow to agent:response-chunk", async () => {
  const { bus } = await loadBridge();
  const chunks = collect<{ blocks: Array<{ type: string; text: string }> }>(bus, "agent:response-chunk");

  stubModule.__emit({ type: "agent_start" });
  stubModule.__emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "hello" },
  });
  stubModule.__emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: " world" },
  });

  const text = chunks.flatMap((c) => c.blocks.map((b) => b.text)).join("");
  assert.equal(text, "hello world");
});

test("thinking_delta events flow to agent:thinking-chunk", async () => {
  const { bus } = await loadBridge();
  const thinks = collect<{ text: string }>(bus, "agent:thinking-chunk");

  stubModule.__emit({ type: "agent_start" });
  stubModule.__emit({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "let me think" },
  });

  assert.deepEqual(thinks.map((t) => t.text), ["let me think"]);
});

test("tool_execution_start/end flow to agent:tool-started + agent:tool-completed", async () => {
  const { bus } = await loadBridge();
  const started = collect<{ title: string; toolCallId: string; kind: string }>(bus, "agent:tool-started");
  const completed = collect<{ toolCallId: string; exitCode: number; kind: string }>(bus, "agent:tool-completed");

  stubModule.__emit({
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName: "bash",
    args: { cmd: "ls" },
  });
  stubModule.__emit({
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    isError: false,
    result: { ok: true },
  });

  assert.equal(started.length, 1);
  assert.equal(started[0]!.title, "bash");
  assert.equal(started[0]!.toolCallId, "call-1");
  assert.equal(started[0]!.kind, "execute");
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.toolCallId, "call-1");
  assert.equal(completed[0]!.exitCode, 0);
});

test("agent_end fires agent:response-done; agent_settled ends processing", async () => {
  const { bus } = await loadBridge();
  const dones = collect<{ response: string }>(bus, "agent:response-done");
  const procs = collect<unknown>(bus, "agent:processing-done");

  stubModule.__emit({ type: "agent_start" });
  stubModule.__emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "ok." },
  });
  stubModule.__emit({ type: "agent_end" });

  assert.equal(dones.length, 1);
  assert.equal(dones[0]!.response, "ok.");
  assert.equal(procs.length, 0, "queued or retried work may still follow agent_end");

  stubModule.__emit({ type: "agent_settled" });
  assert.equal(procs.length, 1);
});

test("a submit while pi is still running queues via followUp instead of prompt", async () => {
  const { bus } = await loadBridge();
  stubModule.__emit({ type: "agent_start" });
  bus.emit("agent:submit", { query: "and also this" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stubModule.__promptCalls(), []);
  assert.deepEqual(stubModule.__followUpCalls(), ["and also this"]);
});

test("agent:cancel-request triggers session.abort", async () => {
  const { bus } = await loadBridge();
  const before = stubModule.__abortCalls().length;
  bus.emit("agent:cancel-request" as any, {});
  await new Promise((r) => setImmediate(r));
  assert.equal(stubModule.__abortCalls().length, before + 1);
});

test("config:get-models answers synchronously from pi's model list (what /model reads)", async () => {
  const { bus } = await loadBridge();
  const errors = collect<{ message: string }>(bus, "ui:error");
  const listed = bus.emitPipe("config:get-models", { models: [], active: null });
  assert.deepEqual(errors, [], "no 'async handler in sync pipe' fault");
  assert.deepEqual(listed.models.map((m) => `${m.provider}/${m.id}`), [
    "stub/stub-model",
    "stub/other-model",
    "deepseek/deepseek-chat",
  ]);
  assert.deepEqual(listed.active, { id: "stub-model", provider: "stub" });
});

test("config:switch-model sets pi's model and announces it", async () => {
  const { bus } = await loadBridge();
  const infos = collect<{ name: string; model?: string }>(bus, "agent:info");
  const notes = collect<{ message: string }>(bus, "ui:info");

  bus.emit("config:switch-model", { id: "other-model", provider: "stub" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stubModule.__setModelCalls().map((m) => m.id), ["other-model"]);
  assert.equal(infos.at(-1)!.model, "stub/other-model");
  assert.match(notes.at(-1)!.message, /Model: stub: other-model/);

  // Agent-mode presets pass a bare id and persist: false — resolved, and quiet.
  const before = notes.length;
  bus.emit("config:switch-model", { id: "deepseek-chat", provider: "", persist: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(infos.at(-1)!.model, "deepseek/deepseek-chat");
  assert.equal(notes.length, before);
  const listed = bus.emitPipe("config:get-models", { models: [], active: null });
  assert.deepEqual(listed.active, { id: "deepseek-chat", provider: "deepseek" });
});

test("/model lists and switches pi's models end to end", async () => {
  const { core, bus } = await loadBridge();
  const slash = (await import("../../src/extensions/slash-commands/index.js")).default;
  slash(core.extensionContext({ quit: () => {} }) as never);
  const errors = collect<{ message: string }>(bus, "ui:error");
  const notes = collect<{ message: string }>(bus, "ui:info");

  bus.emit("command:execute", { name: "/model", args: "" });
  assert.match(notes.at(-1)!.message, /Model: stub-model \[stub\]/);

  bus.emit("command:execute", { name: "/model", args: "other-model" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(errors, []);
  assert.deepEqual(stubModule.__setModelCalls().map((m) => m.id), ["other-model"]);
});

test("backend:models lists pi's models, also after another backend took over", async () => {
  const { core } = await loadBridge();
  const names = () => (core.handlers.call("backend:models", "pi") as Array<{ id: string; provider: string }>)
    .map((m) => `${m.provider}/${m.id}`);
  const expected = ["stub/stub-model", "stub/other-model", "deepseek/deepseek-chat"];
  assert.deepEqual(names(), expected);
  core.bus.emit("agent:register-backend", { name: "other", kill: () => {}, start: async () => {} });
  await core.activateBackend("other");
  assert.deepEqual(names(), expected, "the list from pi's last boot");
});

test("a mode's system prompt reaches pi's run: appended as a section, or replacing it", async () => {
  const { core, bus } = await loadBridge();
  const { handlers } = await stubModule.__loadExtensions();
  assert.equal(handlers.length, 1, "the bridge hooks before_agent_start");
  const run = () => {
    const event = { systemPromptOptions: { sections: { other: "kept" } } };
    const result = handlers[0]!(event);
    return { sections: event.systemPromptOptions.sections, result };
  };

  bus.emit("agent:submit", { query: "q1", systemPrompt: { text: "Be a terminal helper.", mode: "append" } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(run(), { sections: { other: "kept", agent_sh_mode: "Be a terminal helper." }, result: undefined });

  bus.emit("agent:submit", { query: "q2", systemPrompt: { text: "Only this.", mode: "replace" } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(run().result, { systemPrompt: "Only this." });

  bus.emit("agent:submit", { query: "q3" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(run(), { sections: { other: "kept" }, result: undefined }, "a plain query adds nothing");

  const caps = core.handlers.call("backend:capabilities", "pi") as Record<string, boolean>;
  assert.deepEqual({ ...caps }, { systemPrompt: true, jail: false, readOnly: false },
    "no jail on a host that cannot build one, so no read-only either; terminal-only never");
});

test("pi gets suggest_command: it stages the command at the shell prompt", async () => {
  const { bus } = await loadBridge();
  const queued = collect<{ command: string }>(bus, "shell:queue-command");
  const { tools } = await stubModule.__loadExtensions();
  const suggest = tools.find((t) => t.name === "suggest_command");
  assert.ok(suggest, "registered as a pi tool");
  const result = await suggest!.execute("call-1", { command: "git status\n--short" });
  assert.deepEqual(queued, [{ command: "git status --short" }]);
  assert.match(result.content[0].text, /git status --short/);
});

test("pi lists the prompts you typed (without the shell context) and goes back with navigateTree", async () => {
  const { core, bus } = await loadBridge();
  core.handlers.define("query-context:build", () => "<shell_events>\n$ ls\n</shell_events>");
  for (const query of ["first", "second"]) {
    bus.emit("agent:submit", { query });
    await new Promise((r) => setImmediate(r));
  }
  const prompts = bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
  assert.deepEqual(prompts.map((p) => p.text), ["first", "second"]);
  bus.emit("agent:rewind", { id: prompts[1]!.id });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stubModule.__navigateCalls(), ["e2"]);
  assert.deepEqual(bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts.map((p) => p.text), ["first"]);
});

test("j: pi restarts as a process of its own in the jail and back, the conversation carried both ways", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const stub = stubModule as typeof stubModule & { __opened(): Array<unknown[] | null>; __disposed(): number };
  const { core, bus } = await loadBridge();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-jail-test-"));
  const logFile = path.join(dir, "received.jsonl");
  const spawns: any[] = [];
  core.handlers.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
  core.handlers.define("sandbox:jail-instructions", () => ({ text: "# Jailed mode (test)\nmore", web: false }));
  core.handlers.define("sandbox:jail-spawn", (req: any) => {
    spawns.push(req);
    // Not a jail: the fake pi, with pi's arguments (after node and the RPC entry).
    return {
      file: process.execPath, args: [path.resolve("tests/fixtures/fake-pi-rpc.mjs"), ...req.argv.slice(2)],
      env: { ...process.env, ...req.extraEnv, FAKE_PI_LOG: logFile },
      check: () => ({ note: "" }), done: () => ({ note: "" }),
    };
  });
  const received = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const done = collect(bus, "agent:processing-done");
  const said = collect<{ response: string }>(bus, "agent:response-done");
  const infos = collect<{ message: string }>(bus, "ui:info");
  const queued = collect<{ command: string }>(bus, "shell:queue-command");
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  try {
    assert.equal((core.handlers.call("backend:capabilities", "pi") as { jail: boolean }).jail, true);
    bus.emit("agent:submit", { query: "first, in-process" } as never);
    await waitFor(() => stub.__promptCalls().length === 1);

    // Jailed: in-process pi goes, the RPC pi starts on a session file with what was said.
    bus.emit("agent:submit", { query: "hi", jail: { web: false }, systemPrompt: { text: "be brief", mode: "append" } } as never);
    await waitFor(() => said.length === 1);
    assert.equal(stub.__disposed(), 1);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].harness, "pi");
    assert.deepEqual(spawns[0].jail, { web: false });
    assert.match(spawns[0].argv[1], /rpc-entry\.js$/, "pi's own RPC launcher");
    const argv = received()[0].argv as string[];
    const carried = argv[argv.indexOf("--session") + 1]!;
    assert.match(fs.readFileSync(carried, "utf8"), /first, in-process/, "the conversation so far goes along");
    assert.ok(spawns[0].own.includes(argv[argv.indexOf("--session-dir") + 1]), "its session folder is writable in the jail");
    assert.match(argv[argv.indexOf("-e") + 1]!, /rpc-extension\.js$/);
    assert.equal(said[0]!.response, "jailed: hi [be brief] [# Jailed mode (test)]", "the mode prompt and the jail's notes reach it");
    assert.ok(infos.some((i) => /pi: starting in a jail/.test(i.message)));
    assert.deepEqual(received().find((r) => r.type === "extension_ui_response"), { type: "extension_ui_response", id: "ui-1", cancelled: true },
      "a dialog nobody can answer is cancelled");

    // Its prompts to go back to, suggest_command, a model switch: through RPC.
    assert.deepEqual(bus.emitPipe("agent:get-prompts" as any, { prompts: [] } as any), { prompts: [{ id: "r1", text: "hi" }] });
    // A turn ends at pi's agent_settled (processing-done), after its text.
    await waitFor(() => done.length >= 1);
    bus.emit("agent:submit", { query: "please suggest", jail: { web: false } } as never);
    await waitFor(() => said.length === 2 && done.length >= 2);
    assert.deepEqual(queued.map((q) => q.command), ["ls -la"]);
    bus.emit("config:switch-model", { id: "m2" } as never);
    await waitFor(() => received().some((r) => r.type === "set_model"));
    assert.deepEqual(received().find((r) => r.type === "set_model"), { type: "set_model", provider: "p", modelId: "m2", id: received().find((r) => r.type === "set_model").id });
    assert.equal(spawns.length, 1, "the same jail: no restart");

    // Read-only (r): a new jail with the project read-only, the conversation along.
    bus.emit("agent:submit", { query: "look only", readOnly: true, jail: { web: false } } as never);
    await waitFor(() => said.length === 3 && done.length >= 3);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].readOnlyProject, true);
    assert.equal(spawns[0].readOnlyProject, false);
    assert.ok(infos.some((i) => /pi: starting in a jail, the project read-only/.test(i.message)));
    assert.equal(said[2]!.response, "jailed: look only [# Jailed mode (test)]");

    // Out of the jail: back in-process, opened on the jailed session's entries.
    const before = done.length;
    bus.emit("agent:submit", { query: "outside again" } as never);
    await waitFor(() => stub.__promptCalls().length === 2 && done.length >= before);
    const reopened = stub.__opened().at(-1) as Array<{ message?: { content: string } }>;
    assert.deepEqual(reopened.filter((e) => e.message).map((e) => e.message!.content), ["first, in-process", "hi", "please suggest", "look only"]);
    assert.ok(infos.some((i) => /pi: back outside the jail/.test(i.message)));
  } finally {
    void core.handlers.call("backend:activate", "none");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool's output shown as it comes: pi sends all of it each time, only the new part is added", async () => {
  const { bus } = await loadBridge();
  const chunks = collect<{ chunk: string }>(bus, "agent:tool-output-chunk");
  const update = (text: string, toolCallId = "c1") =>
    stubModule.__emit({ type: "tool_execution_update", toolCallId, toolName: "bash", partialResult: { content: [{ type: "text", text }] } });
  stubModule.__emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "x" } });
  update("one\n");
  update("one\ntwo\n");
  update("one\ntwo\n");
  update("two\nthree\n"); // cut to its tail
  stubModule.__emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [] }, isError: false });
  stubModule.__emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "y" } });
  update("one\n", "c2");
  assert.deepEqual(chunks.map((c) => c.chunk), ["one\n", "two\n", "three\n", "one\n"]);

  const { newOutput } = await import(BRIDGE_URL) as { newOutput(seen: string, next: string): string };
  assert.equal(newOutput("abc", "xyz"), "xyz", "nothing in common: all of it");
  assert.equal(newOutput("", "a"), "a");
});
