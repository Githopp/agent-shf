/**
 * pi-bridge against a scripted pi (tests/fixtures/fake-pi-rpc.mjs), run as a
 * process of its own in RPC mode: what it is told, what it answers, the folder
 * it runs in, and the restarts a jail or a `cd` ask for.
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

const BRIDGE_URL = pathToFileURL(path.resolve("examples/extensions/pi-bridge/index.ts")).href;
const RPC_EXTENSION = path.resolve("examples/extensions/pi-bridge/rpc-extension.js");
const FAKE = path.resolve("tests/fixtures/fake-pi-rpc.mjs");
const bridge = await import(BRIDGE_URL) as typeof import("../../examples/extensions/pi-bridge/index.ts");

interface Loaded {
  /** The folder agent-sh says it is in (and the temp dir the test owns). */
  dir: string;
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
  events: Array<{ name: string; payload: any }>;
  /** Every request the fake pi was given to build a jail: none when unjailed. */
  spawns: any[];
  /** Every record the fake pi received; its argv and cwd first, per process. */
  received(): any[];
  /** What each pi process was started with: its argv, its folder, and the
   *  session file it writes the conversation to. */
  starts(): Array<{ argv: string[]; cwd: string; sessionFile: string }>;
  setCwd(dir: string): void;
  of(name: string): any[];
}

const cleanups: Array<() => Promise<void> | void> = [];
test.afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  await new Promise((r) => setTimeout(r, 30));
});

/**
 * The bridge, on a core whose `pi.executable` is a wrapper script around the
 * fake (as an installed `pi` is a program of its own). `executable: false`
 * leaves the setting out, for a PATH with no pi on it.
 */
async function load(opts: { executable?: boolean; jail?: boolean; context?: string } = {}): Promise<Loaded> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-test-"));
  const logFile = path.join(dir, "received.jsonl");
  const executable = path.join(dir, "bin", "pi");
  if (opts.executable !== false) {
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, [
      "#!/bin/sh",
      `export FAKE_PI_LOG='${logFile}'`,
      `exec '${process.execPath}' '${FAKE}' "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    fs.chmodSync(executable, 0o755);
  }
  const core = createCore({
    settingsService: createSettingsService(opts.executable === false ? {} : { pi: { executable } }),
  } as unknown as AppConfig);
  const events: Loaded["events"] = [];
  core.bus.onAny((name, payload) => events.push({ name, payload }));
  const ctx = core.extensionContext({ quit: () => {} });
  let cwd = dir;
  ctx.define("cwd", () => cwd);
  if (opts.context) ctx.define("query-context:build", () => opts.context!);
  const spawns: any[] = [];
  if (opts.jail) {
    // The host's handlers (src/agent/index.ts), as agent-sh defines them.
    ctx.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
    ctx.define("sandbox:jail-instructions", () => ({ text: "# Jailed mode (test)\nmore", web: false }));
    ctx.define("sandbox:jail-spawn", (req: any) => {
      spawns.push(req);
      // Not a jail: the fake pi, with pi's own arguments (after the program).
      return {
        file: process.execPath,
        args: [FAKE, ...req.argv.slice(1)],
        env: { ...process.env, ...req.extraEnv, FAKE_PI_LOG: logFile },
        check: () => ({ note: "" }),
        done: () => ({ note: "" }),
      };
    });
  } else {
    ctx.define("sandbox:jail-spawn", (req: any) => {
      spawns.push(req);
      return { error: "no jail in this test" };
    });
  }
  bridge.default(ctx);
  await core.activateBackend("pi");
  // An empty backend for the cleanup to switch to (which kills pi).
  core.bus.emit("agent:register-backend", { name: "none", kill: () => {} });
  cleanups.push(async () => {
    await core.handlers.call("backend:activate", "none", { persist: false });
    await new Promise((r) => setTimeout(r, 30));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const received = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return {
    dir, core, bus: core.bus, events, spawns,
    received,
    starts: () => received().filter((r) => Array.isArray(r.argv)),
    setCwd: (next) => { cwd = next; },
    of: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
  };
}

/** Submit one query and wait until pi says the turn is over. */
async function ask(b: Loaded, event: Record<string, unknown>): Promise<void> {
  const before = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", event as never);
  await waitFor(() => b.of("agent:processing-done").length > before);
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("pi-bridge registers backend 'pi' after activate", async () => {
  const b = await load();
  const { names, active } = b.bus.emitPipe("config:get-backends", { names: [] as string[], active: null });
  assert.ok(names.includes("pi"), `expected backend "pi" in ${names.join(", ")}`);
  assert.equal(active, "pi");
});

test("pi runs as its own process: the program itself, in the folder agent-sh gives it, no jail around it", async () => {
  const b = await load();
  // What it says it is: `pi --version`, and the model it started on.
  assert.deepEqual(b.of("agent:info").at(-1), { name: "pi", version: "9.9.9-fake", model: "p/m1" });
  assert.deepEqual(b.spawns, [], "no jail: pi is spawned directly");
  const [start] = b.starts();
  assert.equal(b.starts().length, 1);
  assert.equal(start!.cwd, b.dir, "in the folder the shell is in");
  assert.deepEqual(start!.argv.slice(0, 2), ["--mode", "rpc"]);
  assert.match(start!.argv[start!.argv.indexOf("-e") + 1]!, /rpc-extension\.js$/);
  assert.ok(path.isAbsolute(start!.argv[start!.argv.indexOf("--session-dir") + 1]!));
  assert.ok(!start!.argv.includes("--session"), "a new conversation carries nothing");
  assert.deepEqual(b.of("agent:error"), []);
});

test("agent:submit sends the query to pi", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "hello pi" });
  await waitFor(() => b.received().some((r) => r.type === "prompt"));
  assert.equal(b.received().find((r) => r.type === "prompt").message, "hello pi");
});

test("text and thinking deltas flow to agent:response-chunk and agent:thinking-chunk", async () => {
  const b = await load();
  await ask(b, { query: "hello" });
  assert.deepEqual(b.of("agent:response-chunk").map((c) => c.blocks[0].text), ["echo: hello"]);
  assert.deepEqual(b.of("agent:thinking-chunk"), [], "no thinking this time");

  await ask(b, { query: "think about this" });
  assert.deepEqual(b.of("agent:thinking-chunk"), [{ text: "let me think" }]);
  assert.deepEqual(b.of("agent:response-chunk").map((c) => c.blocks[0].text), ["echo: hello", "echo: think about this"]);
});

test("tool_execution_start/end flow to agent:tool-started + agent:tool-completed", async () => {
  const b = await load();
  await ask(b, { query: "tool run" });
  assert.deepEqual(b.of("agent:tool-started").map((s) => [s.title, s.toolCallId, s.kind]), [
    ["bash", "t1", "execute"],
    ["bash", "t2", "execute"],
  ]);
  assert.deepEqual(b.of("agent:tool-completed").map((c) => [c.toolCallId, c.exitCode, c.kind]), [
    ["t1", 0, "execute"],
    ["t2", 0, "execute"],
  ]);
});

test("agent_end ends the text (agent:response-done); agent_settled ends processing", async () => {
  const b = await load();
  await ask(b, { query: "ok" });
  assert.deepEqual(b.of("agent:response-done"), [{ response: "echo: ok" }]);
  assert.equal(b.of("agent:processing-done").length, 1);
  const order = b.events.map((e) => e.name).filter((n) => n.startsWith("agent:processing") || n === "agent:response-done");
  assert.deepEqual(order, ["agent:processing-start", "agent:response-done", "agent:processing-done"]);
});

test("a submit while pi is still answering queues as a followUp, in the same run", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "slow" });
  await waitFor(() => b.of("agent:response-chunk").length === 1);

  b.bus.emit("agent:submit", { query: "and also this" });
  await waitFor(() => b.of("agent:processing-done").length === 1);
  const prompts = b.received().filter((r) => r.type === "prompt");
  assert.deepEqual(prompts.map((r) => [r.message, r.streamingBehavior]), [
    ["slow", undefined],
    ["and also this", "followUp"],
  ]);
  assert.equal(b.of("agent:processing-start").length, 1, "one run, not two");
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: slowecho: and also this");
  assert.deepEqual(b.of("agent:error"), []);
});

test("agent:cancel-request aborts the run in pi", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "slow" });
  await waitFor(() => b.of("agent:response-chunk").length === 1);

  b.bus.emit("agent:cancel-request", {} as never);
  await waitFor(() => b.of("agent:processing-done").length === 1);
  assert.equal(b.received().filter((r) => r.type === "abort").length, 1);
});

test("config:get-models answers synchronously from pi's model list (what /model reads)", async () => {
  const b = await load();
  const errors = b.of("ui:error");
  const listed = b.bus.emitPipe("config:get-models", { models: [], active: null });
  assert.deepEqual(errors, [], "no 'async handler in sync pipe' fault");
  assert.deepEqual(listed.models.map((m) => `${m.provider}/${m.id}`), ["p/m1", "p/m2"]);
  assert.deepEqual(listed.active, { id: "m1", provider: "p" });
});

test("config:switch-model sets pi's model and announces it", async () => {
  const b = await load();
  b.bus.emit("config:switch-model", { id: "m2", provider: "p" });
  await waitFor(() => b.of("agent:info").at(-1).model === "p/m2");
  const set = b.received().find((r) => r.type === "set_model");
  assert.deepEqual({ provider: set.provider, modelId: set.modelId }, { provider: "p", modelId: "m2" });
  assert.match(b.of("ui:info").at(-1).message, /Model: p: m2/);

  // Agent-mode presets pass a bare id and persist: false — resolved, and quiet.
  const notes = b.of("ui:info").length;
  b.bus.emit("config:switch-model", { id: "m1", provider: "", persist: false });
  await waitFor(() => b.of("agent:info").at(-1).model === "p/m1");
  assert.equal(b.of("ui:info").length, notes);
  assert.deepEqual(b.bus.emitPipe("config:get-models", { models: [], active: null }).active, { id: "m1", provider: "p" });
});

test("/model lists and switches pi's models end to end", async () => {
  const b = await load();
  const slash = (await import("../../src/extensions/slash-commands/index.js")).default;
  slash(b.core.extensionContext({ quit: () => {} }) as never);

  b.bus.emit("command:execute", { name: "/model", args: "" });
  assert.match(b.of("ui:info").at(-1).message, /Model: m1 \[p\]/);

  b.bus.emit("command:execute", { name: "/model", args: "m2" });
  await waitFor(() => b.received().some((r) => r.type === "set_model"));
  assert.deepEqual(b.of("ui:error"), []);
  assert.equal(b.received().find((r) => r.type === "set_model").modelId, "m2");
});

test("backend:models lists pi's models, also after another backend took over", async () => {
  const b = await load();
  const names = () => (b.core.handlers.call("backend:models", "pi") as Array<{ id: string; provider: string }>)
    .map((m) => `${m.provider}/${m.id}`);
  const expected = ["p/m1", "p/m2"];
  assert.deepEqual(names(), expected);
  b.core.bus.emit("agent:register-backend", { name: "other", kill: () => {}, start: async () => {} });
  await b.core.activateBackend("other");
  assert.deepEqual(names(), expected, "the list from pi's last start");
});

test("a mode's system prompt reaches pi's run: in a section of its own, or replacing the prompt", async () => {
  const b = await load();
  await ask(b, { query: "q1", systemPrompt: { text: "Be a terminal helper.", mode: "append" } });
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: q1 [mode: Be a terminal helper.]");

  await ask(b, { query: "q2", systemPrompt: { text: "Only this.", mode: "replace" } });
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: q2 [replaced: Only this.]");

  await ask(b, { query: "q3" });
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: q3", "a plain query adds nothing");

  const caps = b.core.handlers.call("backend:capabilities", "pi") as Record<string, boolean>;
  assert.deepEqual({ ...caps }, { systemPrompt: true, jail: false, readOnly: false },
    "no jail on a host that cannot build one, so no read-only either; terminal-only never");
});

test("rpc-extension.js turns that run file into pi's prompt and its suggest_command tool", async () => {
  const mod = await import(pathToFileURL(RPC_EXTENSION).href) as { default(pi: any): void };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extension-test-"));
  const runFile = path.join(dir, "run.json");
  const saved = process.env.AGENT_SH_PI_RUN;
  process.env.AGENT_SH_PI_RUN = runFile;
  cleanups.push(() => {
    if (saved === undefined) delete process.env.AGENT_SH_PI_RUN;
    else process.env.AGENT_SH_PI_RUN = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hooks: Array<(event: any) => any> = [];
  const tools: any[] = [];
  mod.default({ on: (_name: string, fn: any) => hooks.push(fn), registerTool: (t: any) => tools.push(t) });
  const run = () => {
    const event = { systemPromptOptions: { sections: { other: "kept" } } };
    const result = hooks[0]!(event);
    return { sections: event.systemPromptOptions.sections, result };
  };

  fs.writeFileSync(runFile, JSON.stringify({ mode: { text: "Be a terminal helper.", mode: "append" }, jail: "" }));
  assert.deepEqual(run(), { sections: { other: "kept", agent_sh_mode: "Be a terminal helper." }, result: undefined });

  fs.writeFileSync(runFile, JSON.stringify({ mode: { text: "Only this.", mode: "replace" }, jail: "jail notes" }));
  assert.deepEqual(run(), { sections: { other: "kept" }, result: { systemPrompt: "Only this.\n\njail notes" } });

  fs.writeFileSync(runFile, JSON.stringify({ mode: null, jail: "# Jailed mode" }));
  assert.deepEqual(run(), { sections: { other: "kept", agent_sh_jail: "# Jailed mode" }, result: undefined });

  fs.rmSync(runFile);
  assert.deepEqual(run(), { sections: { other: "kept" }, result: undefined }, "no run file: nothing added");
  assert.deepEqual(tools.map((t) => t.name), ["suggest_command"]);
});

test("pi gets suggest_command: it stages the command at the shell prompt", async () => {
  const b = await load();
  await ask(b, { query: "please suggest" });
  assert.deepEqual(b.of("shell:queue-command"), [{ command: "git status --short" }]);
  assert.deepEqual(b.of("agent:tool-started").map((s) => s.title), ["suggest_command"]);
});

test("the submit's conversation options reach query-context:build", async () => {
  const b = await load();
  let received: unknown;
  b.core.handlers.define("query-context:build", (options: unknown) => {
    received = options;
    return "";
  });
  const submit = { query: "first", key: ">", history: false, share: false };
  await ask(b, submit);
  assert.deepEqual(received, submit);
});

test("pi lists the prompts you typed (without the shell context) and goes back with fork", async () => {
  const b = await load({ context: "<shell_events>\n$ ls\n</shell_events>" });
  await ask(b, { query: "first" });
  await ask(b, { query: "second" });

  const prompts = b.bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
  assert.deepEqual(prompts.map((p) => p.text), ["first", "second"]);
  b.bus.emit("agent:rewind", { id: prompts[1]!.id });
  await waitFor(() => b.received().some((r) => r.type === "fork"));
  assert.equal(b.received().find((r) => r.type === "fork").entryId, "r2");

  await waitFor(() => b.bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts.length === 1);
  assert.deepEqual(b.bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts.map((p) => p.text), ["first"]);
});

test("a tool's output shown as it comes: pi sends all of it each time, only the new part is added", async () => {
  const b = await load();
  await ask(b, { query: "tool output" });
  assert.deepEqual(b.of("agent:tool-output-chunk").map((c) => c.chunk), ["one\n", "two\n", "three\n", "fresh\n"]);

  assert.equal(bridge.newOutput("abc", "xyz"), "xyz", "nothing in common: all of it");
  assert.equal(bridge.newOutput("", "a"), "a");
});

test("an edit's diff is shown, and a write's comes from agent-sh's own diff", async () => {
  const b = await load();
  // The host's handler call, as the bridge's ctx gives it.
  const call = (name: string, ...args: any[]) => b.core.handlers.call(name, ...args);
  await ask(b, { query: "edit notes" });
  const done = b.of("agent:tool-completed").find((c) => c.toolCallId === "t3");
  assert.equal(done.kind, "execute");
  assert.equal(done.resultDisplay.body.kind, "diff");
  assert.equal(done.resultDisplay.body.filePath, "notes.txt");
  assert.deepEqual(done.resultDisplay.body.diff.hunks[0].lines.map((l) => [l.type, l.oldNo, l.newNo, l.text]), [
    ["context", 1, 1, "one"],
    ["removed", 2, null, "old"],
    ["added", null, 2, "new"],
    ["context", 3, 3, "three"],
  ]);
  assert.deepEqual([done.resultDisplay.body.diff.added, done.resultDisplay.body.diff.removed], [1, 1]);

  assert.equal(bridge.buildDiffFromTexts(call, "same", "same", false), null, "nothing changed: no diff");
  const changed = bridge.buildDiffFromTexts(call, "a\nb\n", "a\nc\n", false)!;
  assert.deepEqual([changed.added, changed.removed, changed.isNewFile], [1, 1, false]);
  const added = bridge.buildDiffFromTexts(call, "", "one\ntwo", true)!;
  assert.deepEqual([added.added, added.isNewFile, added.hunks.length], [2, true, 1], "a new file: every line added");
});

test("j: the same folder, jail on then off: pi restarts in the jail and back, the conversation carried", async () => {
  const b = await load({ jail: true });
  const notes = () => b.of("ui:info").map((i) => i.message);
  const promptArg = (start: { argv: string[] }, name: string) => start.argv[start.argv.indexOf(name) + 1]!;

  await ask(b, { query: "first, outside" });
  assert.equal(b.starts().length, 1, "plain: the process the backend started");

  // Jailed: a new process through the host's jail, going on from the session file.
  await ask(b, { query: "hi", jail: { web: false }, systemPrompt: { text: "be brief", mode: "append" } });
  assert.equal(b.starts().length, 2);
  assert.equal(b.starts()[1]!.cwd, b.dir, "the same folder");
  const carriedIn = promptArg(b.starts()[1]!, "--session");
  assert.match(fs.readFileSync(carriedIn, "utf8"), /first, outside/, "the conversation so far goes along");
  assert.equal(b.spawns.length, 1);
  assert.equal(b.spawns[0].harness, "pi");
  assert.deepEqual(b.spawns[0].jail, { web: false });
  assert.equal(b.spawns[0].readOnlyProject, false);
  assert.match(b.spawns[0].argv[0], /bin\/pi$/, "the pi program, not node");
  assert.deepEqual(b.spawns[0].argv.slice(1, 3), ["--mode", "rpc"]);
  assert.ok(b.spawns[0].own.includes(promptArg(b.starts()[1]!, "--session-dir")), "its session folder is writable in the jail");
  assert.ok(b.spawns[0].support.some((s: string) => /pi-bridge$/.test(s)), "its extension is there too");
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: hi [mode: be brief] [jail: # Jailed mode (test)]",
    "the mode prompt and the jail's notes reach it");
  assert.ok(notes().some((m) => /pi: starting in a jail/.test(m)));
  assert.deepEqual(b.received().find((r) => r.type === "extension_ui_response"), { type: "extension_ui_response", id: "ui-1", cancelled: true },
    "a dialog nobody can answer is cancelled");

  // The same jail: the same process.
  await ask(b, { query: "again", jail: { web: false } });
  assert.equal(b.starts().length, 2, "the same jail: no restart");

  // Read-only (r): a new jail with the project read-only, the conversation along.
  await ask(b, { query: "look only", readOnly: true, jail: { web: false } });
  assert.equal(b.spawns.length, 2);
  assert.equal(b.spawns[1].readOnlyProject, true);
  assert.ok(notes().some((m) => /pi: starting in a jail, the project read-only/.test(m)));
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: look only [jail: # Jailed mode (test)]");

  // Out of the jail: a new process of its own again, the jailed session carried out.
  await ask(b, { query: "outside again" });
  assert.equal(b.starts().length, 4);
  assert.deepEqual(b.spawns.length, 2, "spawned directly, not through the host's jail");
  const last = b.starts()[3]!;
  assert.equal(last.cwd, b.dir);
  assert.match(fs.readFileSync(promptArg(last, "--session"), "utf8"), /look only/, "the conversation carried back out");
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: outside again", "no jail notes outside");
  assert.ok(notes().some((m) => /pi: back outside the jail/.test(m)));
});

test("a cd to another folder starts a new pi there, with nothing of the old conversation", async () => {
  const b = await load();
  await ask(b, { query: "here" });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-cd-"));
  cleanups.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  b.setCwd(elsewhere);

  await ask(b, { query: "there" });
  const starts = b.starts();
  assert.equal(starts.length, 2, "another process");
  assert.equal(starts[1]!.cwd, elsewhere, "in the new folder");
  assert.ok(!starts[1]!.argv.includes("--session"), "a new conversation: nothing carried");
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: there");
  assert.deepEqual(b.of("ui:info").filter((i) => /^\(pi:/.test(i.message)), [], "agent-sh announces the new conversation itself");
  assert.deepEqual(b.of("agent:error"), []);
});

test("another backend taking over and pi coming back in the same folder: the conversation goes on", async () => {
  const b = await load();
  await ask(b, { query: "remember this" });
  const first = b.starts()[0]!;
  assert.equal(b.starts().length, 1);
  // An empty backend to switch to, as `>` on another mode does.
  b.bus.emit("agent:register-backend", { name: "other", kill: () => {}, start: async () => {} });

  // Switched away: pi stops, as its kill() says.
  await b.core.activateBackend("other");
  // `?` on ash, then `>` on pi again: a new pi process, in the same folder.
  await b.core.activateBackend("pi");
  const starts = b.starts();
  assert.equal(starts.length, 2);
  assert.equal(starts[1]!.cwd, b.dir, "the folder pi was left in");
  assert.equal(starts[1]!.argv[starts[1]!.argv.indexOf("--session") + 1], first.sessionFile,
    "the second pi opens the session file the first one wrote");

  await ask(b, { query: "and now this" });
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: and now this");
  assert.match(fs.readFileSync(first.sessionFile, "utf8"), /remember this/,
    "the earlier prompt is in the file the second pi opened");
  assert.deepEqual(b.of("agent:error"), []);
});

test("pi coming back in another folder starts a new conversation there", async () => {
  const b = await load();
  await ask(b, { query: "here" });
  b.bus.emit("agent:register-backend", { name: "other", kill: () => {}, start: async () => {} });
  await b.core.activateBackend("other");

  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-back-"));
  cleanups.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  b.setCwd(elsewhere);

  await b.core.activateBackend("pi");
  const starts = b.starts();
  assert.equal(starts.length, 2, "another process");
  assert.equal(starts[1]!.cwd, elsewhere, "in the folder the shell is in now");
  assert.ok(!starts[1]!.argv.includes("--session"), "another folder is another conversation");

  await ask(b, { query: "there" });
  assert.equal(b.of("agent:response-done").at(-1).response, "echo: there");
  assert.deepEqual(b.of("agent:error"), []);
});

test("kill() stops pi but keeps its session folder while agent-sh runs", async () => {
  const b = await load();
  await ask(b, { query: "keep me" });
  const first = b.starts()[0]!;
  const sessions = first.argv[first.argv.indexOf("--session-dir") + 1]!;
  assert.ok(first.sessionFile.startsWith(sessions + path.sep), "the file lives in that folder");

  b.bus.emit("agent:register-backend", { name: "other", kill: () => {}, start: async () => {} });
  await b.core.activateBackend("other");
  // pi's process stopping deletes nothing: only agent-sh exiting does.
  await new Promise((r) => setTimeout(r, 100));

  assert.ok(fs.existsSync(sessions), "the session folder is still there");
  assert.match(fs.readFileSync(first.sessionFile, "utf8"), /keep me/, "and the carried file with it");
});

test("without a pi program: a clear error at start and on submit, and nothing hangs", async () => {
  const savedPath = process.env.PATH;
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-nopath-"));
  process.env.PATH = empty;
  cleanups.push(() => {
    process.env.PATH = savedPath;
    fs.rmSync(empty, { recursive: true, force: true });
  });
  const b = await load({ executable: false });

  assert.match(b.of("ui:error").at(-1).message, /pi: no `pi` program found on PATH \(set pi\.executable in settings\)/);
  assert.deepEqual(b.starts(), [], "nothing was started");

  b.bus.emit("agent:submit", { query: "hello" });
  await waitFor(() => b.of("agent:processing-done").length === 1);
  assert.match(b.of("agent:error").at(-1).message, /pi: no `pi` program found on PATH/);
});
