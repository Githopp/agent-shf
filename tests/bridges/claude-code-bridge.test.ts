/**
 * claude-code-bridge against a scripted `claude` (tests/fixtures/fake-claude.mjs),
 * run as a process of its own per query: the flags each mode gives it, what
 * it is told on stdin, and how its stream-json messages reach agent-sh's bus.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { createCore } from "../../src/core/index.js";
import { createSettingsService } from "../../src/core/settings.js";
import type { AppConfig } from "../../src/shell/host-types.js";

const BRIDGE_DIR = path.resolve("examples/extensions/claude-code-bridge");
const BRIDGE_URL = pathToFileURL(path.join(BRIDGE_DIR, "index.ts")).href;
const SUGGEST_SERVER = path.join(BRIDGE_DIR, "suggest-command-mcp.js");
const RESTRICT_HOOK = path.join(BRIDGE_DIR, "restrict-hook.js");
const FAKE = path.resolve("tests/fixtures/fake-claude.mjs");
const bridge = await import(BRIDGE_URL) as typeof import("../../examples/extensions/claude-code-bridge/index.ts");
const hook = await import(pathToFileURL(RESTRICT_HOOK).href) as {
  decide(run: unknown, input: unknown): { hookSpecificOutput: { permissionDecision: string; updatedInput?: Record<string, unknown> } };
};

interface Loaded {
  dir: string;
  core: ReturnType<typeof createCore>;
  bus: ReturnType<typeof createCore>["bus"];
  /** Every request to build a jail: none when unjailed. */
  spawns: any[];
  /** Every record in the fake's log, its own included (argv, stdinClosed). */
  records(): any[];
  /** What each query process was started with, in order (not discovery probes). */
  starts(): Array<{ argv: string[]; cwd: string }>;
  /** The last query start's argv. */
  argv(): string[];
  /** Every record the query processes received on stdin (not discovery probes). */
  received(): any[];
  of(name: string): any[];
}

const cleanups: Array<() => Promise<void> | void> = [];
test.afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  await new Promise((r) => setTimeout(r, 20));
});

interface LoadOptions {
  /** false: no `claude.executable` setting (claude looked up on PATH). */
  executable?: boolean;
  /** Define the host's jail handlers, with this note after each jailed run. */
  jail?: { note: string };
  context?: string;
  settings?: Record<string, unknown>;
  /** How the no-prompt discovery process answers; default: no reply. */
  discovery?: "reply" | "unknown-option" | "timeout" | "error" | "none";
  /** The model field of each query's system/init, as JSON. */
  initModel?: unknown;
}

/**
 * The bridge, on a core whose `claude-code.executable` is a wrapper script
 * around the fake (as an installed `claude` is a program of its own).
 */
async function load(opts: LoadOptions = {}): Promise<Loaded> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-code-bridge-test-"));
  const logFile = path.join(dir, "received.jsonl");
  const executable = path.join(dir, "bin", "claude");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  fs.writeFileSync(executable, [
    "#!/bin/sh",
    `export FAKE_CLAUDE_LOG=${quote(logFile)}`,
    ...(opts.discovery ? [`export FAKE_CLAUDE_DISCOVERY=${quote(opts.discovery)}`] : []),
    ...(opts.initModel !== undefined ? [`export FAKE_CLAUDE_INIT_MODEL=${quote(JSON.stringify(opts.initModel))}`] : []),
    `exec ${quote(process.execPath)} ${quote(FAKE)} "$@"`,
    "",
  ].join("\n"), { mode: 0o755 });
  const work = path.join(dir, "work");
  fs.mkdirSync(work);
  const claudeSettings = { ...(opts.executable === false ? {} : { executable }), ...(opts.settings ?? {}) };
  const core = createCore({
    settingsService: createSettingsService({ "claude-code": claudeSettings }),
  } as unknown as AppConfig);
  const events: Array<{ name: string; payload: any }> = [];
  core.bus.onAny((name, payload) => events.push({ name, payload }));
  const ctx = core.extensionContext({ quit: () => {} });
  ctx.define("cwd", () => work);
  if (opts.context) ctx.define("query-context:build", () => opts.context!);
  const spawns: any[] = [];
  if (opts.jail) {
    const note = opts.jail.note;
    // The host's handlers (src/agent/index.ts), as agent-sh defines them.
    ctx.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
    ctx.define("sandbox:jail-instructions", (req: { jail: { web?: boolean } }) =>
      ({ text: "# Jailed mode\n(the jail)", web: req.jail.web !== false }));
    ctx.define("sandbox:jail-spawn", (req: any) => {
      spawns.push(req);
      // Not a jail: the fake claude, with claude's own arguments (after the program).
      return {
        file: process.execPath,
        args: [FAKE, ...req.argv.slice(1)],
        env: {
          ...process.env,
          FAKE_CLAUDE_LOG: logFile,
          ...(opts.initModel !== undefined ? { FAKE_CLAUDE_INIT_MODEL: JSON.stringify(opts.initModel) } : {}),
        },
        done: () => ({ moved: [], denied: [], note }),
      };
    });
  }
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default as typeof bridge.default)(ctx);
  await core.activateBackend("claude-code");
  core.bus.emit("agent:register-backend", { name: "none", kill: () => {} });
  cleanups.push(async () => {
    await core.handlers.call("backend:activate", "none", { persist: false });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const records = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const starts = () => records().filter((r) => Array.isArray(r.argv) && !r.discovery);
  return {
    dir: work, core, bus: core.bus, spawns,
    records,
    starts,
    argv: () => starts().at(-1)!.argv,
    received: () => records().filter((r) => !Array.isArray(r.argv) && !r.stdinClosed && !r.discovery),
    of: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
  };
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Submit one query and wait until the bridge says the turn is over. */
async function ask(b: Loaded, event: Record<string, unknown>): Promise<void> {
  const before = b.of("agent:processing-done").length;
  b.bus.emit("agent:submit", event as never);
  await waitFor(() => b.of("agent:processing-done").length > before);
}

/** A flag's value in `argv` (`--name=value`), or undefined. */
function flag(argv: string[], name: string): string | undefined {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 1);
}

const responseText = (b: Loaded) =>
  b.of("agent:response-chunk").flatMap((c) => c.blocks.map((x: { text: string }) => x.text)).join("");

async function waitForDiscovery(b: Loaded): Promise<void> {
  await waitFor(() => b.of("agent:info").some((info) => info.version === "2.1.358"));
}

const thinkingOf = (b: Loaded) => b.core.handlers.call("backend:thinking", "claude-code") as {
  level: string;
  levels: string[];
  supported: boolean;
  perQuery: boolean;
};

test("claude-code-bridge registers backend 'claude-code' after activate", async () => {
  const b = await load();
  const { names, active } = b.bus.emitPipe("config:get-backends", { names: [] as string[], active: null });
  assert.ok(names.includes("claude-code"), `expected backend "claude-code" in ${names.join(", ")}`);
  assert.equal(active, "claude-code");
  assert.deepEqual(b.of("agent:info").at(-1), { name: "claude-code", version: "1.0", provider: "claude-code" });
});

test("a query runs the installed claude in the agent's folder: the prompt on stdin, the standard flags, suggest_command from its MCP server", async () => {
  const b = await load();
  await ask(b, { query: "do the thing" });

  const [start] = b.starts();
  assert.equal(start!.cwd, fs.realpathSync(b.dir));
  const argv = start!.argv;
  for (const f of ["-p", "--output-format=stream-json", "--verbose", "--input-format=stream-json", "--include-partial-messages"]) {
    assert.ok(argv.includes(f), `${f} in ${argv.join(" ")}`);
  }
  assert.equal(flag(argv, "--allowedTools"), "Read,Edit,Write,Bash,Glob,Grep,mcp__agent-sh__suggest_command");
  assert.equal(flag(argv, "--permission-mode"), "acceptEdits");
  assert.equal(flag(argv, "--setting-sources"), undefined, "your settings load as Claude Code loads them");
  assert.equal(flag(argv, "--resume"), undefined, "the first query starts a session");
  const mcp = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!);
  assert.deepEqual(mcp, { mcpServers: { "agent-sh": { type: "stdio", command: process.execPath, args: [SUGGEST_SERVER] } } });
  assert.match(flag(argv, "--append-system-prompt")!, /You are running inside agent-sh/);

  assert.deepEqual(b.received(), [{
    type: "user", message: { role: "user", content: "do the thing" }, parent_tool_use_id: null, session_id: "",
  }]);
  assert.equal(responseText(b), "echo: do the thing");
  assert.deepEqual(b.of("agent:response-done"), [{ response: "echo: do the thing" }]);
  assert.deepEqual(b.of("agent:error"), []);
});

test("per-query context goes before the prompt", async () => {
  const b = await load({ context: "<shell_events>ls</shell_events>" });
  await ask(b, { query: "what did I run" });
  assert.equal(b.received()[0]!.message.content, "<shell_events>ls</shell_events>\n\nwhat did I run");
});

test("the submit's conversation options reach query-context:build", async () => {
  const b = await load();
  let received: unknown;
  b.core.handlers.define("query-context:build", (options: unknown) => {
    received = options;
    return "";
  });
  const submit = { query: "q", key: "+", agent: "orchestrator", history: false, share: false };
  await ask(b, submit);
  assert.deepEqual(received, submit);
});

test("thinking streams to agent:thinking-chunk", async () => {
  const b = await load();
  await ask(b, { query: "think" });
  assert.deepEqual(b.of("agent:thinking-chunk").map((t) => t.text), ["considering"]);
  assert.equal(responseText(b), "thought");
});

test("a tool call shows as started, then completed with its output", async () => {
  const b = await load();
  await ask(b, { query: "tool" });
  const [started] = b.of("agent:tool-started");
  assert.equal(started.title, "Bash");
  assert.equal(started.toolCallId, "tool-1");
  assert.equal(started.kind, "execute");
  assert.equal(started.displayDetail, "$ ls");
  const [completed] = b.of("agent:tool-completed");
  assert.equal(completed.toolCallId, "tool-1");
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.rawOutput, "file1.txt\nfile2.txt\n");
});

test("suggest_command stages its command at the shell prompt, on one line", async () => {
  const b = await load();
  await ask(b, { query: "suggest" });
  assert.deepEqual(b.of("shell:queue-command"), [{ command: "ls -la | wc -l" }]);
});

test("a Write shows its diff, from the host's diff:compute", async () => {
  const b = await load();
  fs.writeFileSync(path.join(b.dir, "notes.txt"), "old\n");
  await ask(b, { query: "edit" });
  const [completed] = b.of("agent:tool-completed");
  assert.equal(completed.resultDisplay.summary, "+2 -1");
  assert.equal(completed.resultDisplay.body.kind, "diff");
  assert.equal(completed.resultDisplay.body.filePath, path.join(b.dir, "notes.txt"));
});

test("cancel sends claude an interrupt: the turn ends quietly with what was said", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "slow" } as never);
  await waitFor(() => responseText(b) === "partial");
  b.bus.emit("agent:cancel-request" as any, {});
  await waitFor(() => b.of("agent:processing-done").length === 1);
  assert.equal(b.received().filter((r) => r.type === "control_request" && r.request?.subtype === "interrupt").length, 1);
  assert.deepEqual(b.of("agent:error"), [], "an interrupted turn is no error (claude leaves with exit code 1)");
  assert.deepEqual(b.of("agent:response-done"), [{ response: "partial" }]);
});

test("a background subagent: stdin stays open until the background turn's result", async () => {
  const b = await load();
  await ask(b, { query: "background" });
  const closed = b.records().filter((r) => r.stdinClosed && !r.discovery);
  assert.equal(closed.length, 1, "stdin closed exactly once");
  assert.equal(closed[0]!.afterBackground, true, "stdin closed only after the second result, not at the first");
});

test("a background subagent: both turns' text reaches the answer, and processing-done comes once, after the exit", async () => {
  const b = await load();
  await ask(b, { query: "background" });
  assert.equal(responseText(b), "main turn. second turn. ");
  assert.deepEqual(b.of("agent:response-done"), [{ response: "main turn. second turn. " }]);
  assert.deepEqual(b.of("agent:error"), []);
  assert.equal(b.of("agent:processing-done").length, 1);
  assert.deepEqual(b.of("agent:tool-started"), [], "the subagent's tool call is not the answer's");
});

test("a task that finishes before the main result: stdin stays open until the notification turn's result, and both texts arrive", async () => {
  const b = await load();
  await ask(b, { query: "background-early" });
  const closed = b.records().filter((r) => r.stdinClosed && !r.discovery);
  assert.equal(closed.length, 1, "stdin closed exactly once");
  assert.equal(closed[0]!.afterBackground, true, "stdin closed only after the notification turn's result, not at the main result");
  assert.equal(responseText(b), "main turn. second turn. ");
  assert.deepEqual(b.of("agent:response-done"), [{ response: "main turn. second turn. " }]);
  assert.deepEqual(b.of("agent:error"), []);
});

test("going back after a background query resumes at a main-chain entry, never a subagent's", async () => {
  const b = await load();
  await ask(b, { query: "background" });
  await ask(b, { query: "next" });
  const prompts = () => b.bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
  assert.deepEqual(prompts().map((p) => p.text), ["background", "next"]);
  b.bus.emit("agent:rewind", { id: prompts()[1]!.id });
  await ask(b, { query: "next, again" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new");
  assert.equal(flag(b.argv(), "--resume-session-at"), "u-background-2", "the last main-chain entry, not the subagent's u-sub-1 or u-sub-2");
  assert.ok(b.argv().includes("--fork-session"), "the old transcript stays as it was");
});

test("cancel during the background phase interrupts: the turn ends with what was said", async () => {
  const b = await load();
  b.bus.emit("agent:submit", { query: "background" } as never);
  await waitFor(() => responseText(b) === "main turn. ");
  // Let the first result arrive: the turn is in its background phase now.
  await new Promise((r) => setTimeout(r, 50));
  b.bus.emit("agent:cancel-request" as any, {});
  await waitFor(() => b.of("agent:processing-done").length === 1);
  assert.equal(b.received().filter((r) => r.type === "control_request" && r.request?.subtype === "interrupt").length, 1);
  assert.deepEqual(b.of("agent:error"), [], "an interrupted turn is no error");
  assert.deepEqual(b.of("agent:response-done"), [{ response: "main turn. " }]);
});

test("claude leaving without an answer is an error with what it said on stderr", async () => {
  const b = await load();
  await ask(b, { query: "fail" });
  assert.equal(b.of("agent:error").length, 1);
  assert.match(b.of("agent:error")[0].message, /claude-code stopped \(exit code 2\):\nboom: not logged in/);
});

test("an error result with no text is said as an error", async () => {
  const b = await load();
  await ask(b, { query: "apierror" });
  assert.deepEqual(b.of("agent:error").map((e) => e.message), ["claude-code: Invalid API key · Please run /login"]);
});

test("a limit reached in the middle of an answer is said: the text so far stays, and the error comes after it", async () => {
  const b = await load();
  await ask(b, { query: "limit" });
  assert.equal(responseText(b), "I will look first.");
  assert.deepEqual(b.of("agent:error").map((e) => e.message), ["claude-code: You've hit your 5-hour limit · resets 4:30am"]);
  assert.equal(b.of("agent:processing-done").length, 1);
});

test("a limit reached before any text is said once, not twice", async () => {
  const b = await load();
  await ask(b, { query: "limit-first" });
  const said = [responseText(b), ...b.of("agent:error").map((e) => e.message)].join("\n");
  assert.equal(said.split("You've hit your 5-hour limit").length - 1, 1);
});

test("while claude waits to ask the API again, it says so; short waits stay quiet", async () => {
  const b = await load();
  await ask(b, { query: "retry" });
  assert.deepEqual(b.of("ui:info").map((e) => e.message), [
    "claude-code: the API is overloaded (529); try 3 of 10 in 10 s",
    "claude-code: no answer from the API; try 4 of 10 in 39 s",
  ]);
  assert.equal(responseText(b), "done after retry");
  assert.deepEqual(b.of("agent:error"), []);
});

test("a control request from claude is refused, not left waiting", async () => {
  const b = await load();
  await ask(b, { query: "ask" });
  const answer = b.received().find((r) => r.type === "control_response");
  assert.equal(answer?.response.subtype, "error");
  assert.equal(answer?.response.request_id, "ask-1");
  assert.equal(responseText(b), "echo: ask");
});

test("without a claude on PATH or in settings, a query says so", async () => {
  const b = await load({ executable: false });
  const saved = process.env.PATH;
  process.env.PATH = path.join(b.dir, "nothing-here");
  try {
    await ask(b, { query: "hello" });
  } finally {
    process.env.PATH = saved;
  }
  assert.match(b.of("agent:error")[0].message, /no `claude` program found on PATH/);
  assert.deepEqual(b.starts(), []);
});

test("claudeProgram: the setting, else claude on PATH, else none", () => {
  assert.equal(bridge.claudeProgram("/opt/claude"), "/opt/claude");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-path-"));
  const saved = process.env.PATH;
  try {
    process.env.PATH = dir;
    assert.equal(bridge.claudeProgram(undefined), null);
    fs.writeFileSync(path.join(dir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(bridge.claudeProgram(""), path.join(dir, "claude"));
  } finally {
    process.env.PATH = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Agent-mode restrictions ─────────────────────────────────────────

test("claude-code declares the restrictions it enforces", async () => {
  const b = await load();
  const active = b.core.handlers.call("backend:active") as { name: string; capabilities: Record<string, boolean> };
  assert.deepEqual(active, {
    name: "claude-code",
    capabilities: { readOnly: true, terminalOnly: true, systemPrompt: true, agent: true, jail: false },
  }, "no jail on a host that cannot build one");
  b.core.handlers.define("sandbox:jail-status", () => ({ available: true, web: "pasta" }));
  assert.equal((b.core.handlers.call("backend:capabilities", "claude-code") as { jail: boolean }).jail, true);
});

test("j: claude starts in the host's jail, asks nothing there, and the jail's note comes after the answer", async () => {
  const b = await load({ jail: { note: "[jail: .mcp.json moved]" } });
  const order: string[] = [];
  b.bus.on("ui:info", () => order.push("info"));
  b.bus.on("agent:processing-done", () => order.push("done"));

  await ask(b, { query: "build it", jail: { web: false } });
  assert.equal(b.spawns.length, 1);
  const req = b.spawns[0];
  assert.equal(req.argv[0], path.join(path.dirname(b.dir), "bin", "claude"), "the installed claude, by its full path");
  assert.deepEqual(req.argv.slice(1), b.argv(), "claude's own flags, as unjailed");
  assert.equal(req.cwd, b.dir);
  assert.equal(req.harness, "claude-code");
  assert.deepEqual(req.jail, { web: false });
  assert.ok(req.support.includes(BRIDGE_DIR), "its MCP server is readable in the jail");
  assert.ok(req.support.includes(path.dirname(process.execPath)), "and the Node that runs it");

  const argv = b.argv();
  assert.equal(flag(argv, "--permission-mode"), "bypassPermissions");
  assert.ok(argv.includes("--allow-dangerously-skip-permissions"));
  assert.equal(flag(argv, "--disallowedTools"), "WebSearch,WebFetch", "web off: no web tools (WebSearch runs on Anthropic's side)");
  assert.match(flag(argv, "--append-system-prompt")!, /# Jailed mode\n\(the jail\)/);
  assert.deepEqual(b.of("ui:info").map((i) => i.message), ["[jail: .mcp.json moved]"]);
  assert.deepEqual(order, ["info", "done"], "the note comes after the answer, before the prompt returns");

  await ask(b, { query: "q", jail: { web: true } });
  assert.equal(flag(b.argv(), "--disallowedTools"), undefined);
  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--permission-mode"), "acceptEdits", "outside the jail: as before");
  assert.equal(b.spawns.length, 2, "no jail asked for the last one");
});

/** The restricted run's hook: its command and the run it was given. */
function restrictHook(argv: string[]): { command: string; run: any } {
  const settings = JSON.parse(flag(argv, "--settings")!);
  const command = settings.hooks.PreToolUse[0].hooks[0].command as string;
  assert.equal(settings.hooks.PreToolUse[0].matcher, "*");
  const b64 = command.split(" ").at(-1)!;
  return { command, run: JSON.parse(Buffer.from(b64, "base64").toString("utf8")) };
}

test("a read-only run keeps only read tools and its hook runs Bash through the host's sandbox argv", async () => {
  const b = await load();
  b.core.handlers.define("sandbox:read-only-argv", (cmd: string) => ["bwrap", "--ro-bind", "/", "/", "--", "bash", "-c", cmd]);
  await ask(b, { query: "inspect", readOnly: true });

  const argv = b.argv();
  assert.equal(flag(argv, "--tools"), "Read,Glob,Grep,Bash");
  assert.equal(flag(argv, "--allowedTools"), "Read,Glob,Grep,Bash,mcp__agent-sh__suggest_command");
  assert.equal(flag(argv, "--permission-mode"), "dontAsk");
  assert.equal(flag(argv, "--setting-sources"), "", "no user or project settings");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.match(flag(argv, "--append-system-prompt")!, /Read-only mode/);

  const { command, run } = restrictHook(argv);
  assert.deepEqual(run, {
    mode: "read-only",
    allowed: ["Read", "Glob", "Grep", "Bash", "mcp__agent-sh__suggest_command"],
    sandbox: { before: ["bwrap", "--ro-bind", "/", "/", "--", "bash", "-c"], after: [] },
  });
  // The hook as claude runs it: the command line through a shell, the tool call on stdin.
  const asClaudeRunsIt = (input: unknown) =>
    JSON.parse(execFileSync("sh", ["-c", command], { input: JSON.stringify(input), encoding: "utf8" }));
  const bash = asClaudeRunsIt({ tool_name: "Bash", tool_input: { command: "touch x; echo 'hi'", description: "d" } });
  assert.equal(bash.hookSpecificOutput.permissionDecision, "allow");
  assert.deepEqual(bash.hookSpecificOutput.updatedInput, {
    command: `bwrap --ro-bind / / -- bash -c 'touch x; echo '\\''hi'\\'''`, description: "d",
  });
  assert.equal(asClaudeRunsIt({ tool_name: "Write", tool_input: {} }).hookSpecificOutput.permissionDecision, "deny");

  for (const name of ["Write", "Edit", "NotebookEdit", "WebFetch", "Task", "mcp__other__tool", ""]) {
    assert.equal(hook.decide(run, { tool_name: name, tool_input: {} }).hookSpecificOutput.permissionDecision, "deny", `${name} must be denied`);
  }
  assert.equal(hook.decide(run, { tool_name: "Read", tool_input: { file_path: "/etc/hosts" } }).hookSpecificOutput.permissionDecision, "allow");
  assert.equal(hook.decide(null, { tool_name: "Read" }).hookSpecificOutput.permissionDecision, "deny", "no run: nothing allowed");
});

test("without a sandbox a read-only run has no Bash at all", async () => {
  const b = await load();
  b.core.handlers.define("sandbox:read-only-argv", () => null);
  await ask(b, { query: "inspect", readOnly: true });
  assert.equal(flag(b.argv(), "--tools"), "Read,Glob,Grep");
  const { run } = restrictHook(b.argv());
  assert.equal(run.sandbox, null);
  assert.equal(hook.decide(run, { tool_name: "Bash", tool_input: { command: "ls" } }).hookSpecificOutput.permissionDecision, "deny");
  assert.match(flag(b.argv(), "--append-system-prompt")!, /Bash is unavailable/);
});

test("a terminal-only run has no built-in tools, only suggest_command", async () => {
  const b = await load();
  await ask(b, { query: "why did that fail", terminalOnly: true });
  const argv = b.argv();
  assert.equal(flag(argv, "--tools"), "");
  assert.equal(flag(argv, "--allowedTools"), "mcp__agent-sh__suggest_command");
  assert.match(flag(argv, "--append-system-prompt")!, /Terminal-only mode/);
  assert.equal(restrictHook(argv).run.mode, "terminal-only");
});

test("mode system prompts append to, or replace, Claude Code's", async () => {
  const b = await load();
  await ask(b, { query: "q", systemPrompt: { text: "Explain every flag.", mode: "append" } });
  assert.match(flag(b.argv(), "--append-system-prompt")!, /Explain every flag\./);
  assert.equal(flag(b.argv(), "--system-prompt"), undefined);
  await ask(b, { query: "q", systemPrompt: { text: "Only this.", mode: "replace" } });
  assert.equal(flag(b.argv(), "--system-prompt"), "Only this.");
  assert.equal(flag(b.argv(), "--append-system-prompt"), undefined);
});

// ── Agent runs ──────────────────────────────────────────────────────

test("an agent run passes --agent to claude, in rw and in the jail", async () => {
  const b = await load({ jail: { note: "[jail: .mcp.json moved]" } });
  await ask(b, { query: "q", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--agent"), "orchestrator");
  assert.equal(b.spawns.length, 0, "no jail asked for a plain rw run");
  await ask(b, { query: "q", agent: "orchestrator", jail: { web: false } });
  assert.equal(flag(b.argv(), "--agent"), "orchestrator", "the jailed run carries --agent too");
  assert.equal(b.spawns.length, 1);
  assert.equal(flag(b.argv(), "--permission-mode"), "bypassPermissions");
});

test("an agent run leaves --model out (the agent file's own model applies); a plain run keeps it", async () => {
  const b = await load({ settings: { model: "haiku" } });
  await ask(b, { query: "q", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--agent"), "orchestrator");
  assert.equal(flag(b.argv(), "--model"), undefined, "no --model on an agent run, even with a model set");
  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--agent"), undefined);
  assert.equal(flag(b.argv(), "--model"), "haiku", "a run without an agent keeps --model");
});

test("r and t with an agent are refused before claude starts: agent:error with the message", async () => {
  const b = await load();
  await ask(b, { query: "q", agent: "orchestrator", readOnly: true });
  await ask(b, { query: "q", agent: "orchestrator", terminalOnly: true });
  assert.deepEqual(b.of("agent:error").map((e) => e.message), [
    "agent orchestrator needs rw or j access",
    "agent orchestrator needs rw or j access",
  ]);
  assert.deepEqual(b.starts(), [], "no claude started");
});

test("one session per agent: a query resumes its own agent's session, not another agent's", async () => {
  const b = await load();
  await ask(b, { query: "one" });
  assert.equal(flag(b.argv(), "--resume"), undefined, "the first query starts a session");
  await ask(b, { query: "two", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--resume"), undefined, "the agent's first query starts its own session, fresh");
  assert.equal(flag(b.argv(), "--agent"), "orchestrator");
  await ask(b, { query: "three" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new", "the plain conversation goes on");
  await ask(b, { query: "four", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new-orchestrator", "the agent's conversation goes on");
});

test("agent:get-prompts and agent:rewind answer per agent; agent:reset-session clears every agent", async () => {
  const b = await load();
  await ask(b, { query: "plain one" });
  await ask(b, { query: "agent one", agent: "orchestrator" });
  await ask(b, { query: "plain two" });
  const prompts = (agent?: string) =>
    b.bus.emitPipe("agent:get-prompts", { prompts: [], ...(agent ? { agent } : {}) }).prompts as Array<{ id: string; text: string }>;
  assert.deepEqual(prompts().map((p) => p.text), ["plain one", "plain two"]);
  assert.deepEqual(prompts("orchestrator").map((p) => p.text), ["agent one"]);

  // Going back in the plain conversation leaves the agent's alone.
  b.bus.emit("agent:rewind", { id: prompts()[1]!.id });
  assert.deepEqual(prompts().map((p) => p.text), ["plain one"]);
  assert.deepEqual(prompts("orchestrator").map((p) => p.text), ["agent one"]);
  await ask(b, { query: "plain two, again" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new");
  assert.equal(flag(b.argv(), "--resume-session-at"), "u-plain one");
  assert.ok(b.argv().includes("--fork-session"), "the old transcript stays as it was");

  // Going back to before the agent's first prompt starts it afresh.
  b.bus.emit("agent:rewind", { id: prompts("orchestrator")[0]!.id, agent: "orchestrator" });
  assert.deepEqual(prompts("orchestrator"), []);
  assert.deepEqual(prompts().map((p) => p.text), ["plain one", "plain two, again"], "the plain conversation is untouched");
  await ask(b, { query: "agent one, again", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--resume"), undefined, "the agent's conversation starts fresh");

  // Reset clears every agent's session.
  b.bus.emit("agent:reset-session", {});
  assert.deepEqual(prompts(), []);
  assert.deepEqual(prompts("orchestrator"), []);
  await ask(b, { query: "after reset" });
  assert.equal(flag(b.argv(), "--resume"), undefined);
});

test("a targeted reset clears one agent and leaves the plain session running", async () => {
  const b = await load();
  await ask(b, { query: "plain one" });
  await ask(b, { query: "agent one", agent: "orchestrator" });
  const prompts = (agent?: string) =>
    b.bus.emitPipe("agent:get-prompts", { prompts: [], ...(agent ? { agent } : {}) }).prompts as Array<{ text: string }>;

  b.bus.emit("agent:reset-session", { reason: "new", agent: "orchestrator" });
  assert.deepEqual(prompts().map((prompt) => prompt.text), ["plain one"]);
  assert.deepEqual(prompts("orchestrator"), []);
  await ask(b, { query: "plain two" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new");
  await ask(b, { query: "agent two", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--resume"), undefined, "only the targeted agent starts fresh");
});

test("backend:agents is [] before a query and the init's list after one; the setting limits it", async () => {
  const b = await load();
  const listed = () => b.core.handlers.call("backend:agents", "claude-code") as string[];
  assert.deepEqual(listed(), [], "no query yet: no list seen");
  await ask(b, { query: "q" });
  assert.deepEqual(listed(), ["claude", "Explore", "general-purpose", "orchestrator", "vibe-coder"], "the init's list");

  const c = await load({ settings: { agents: ["orchestrator"] } });
  const listedC = () => c.core.handlers.call("backend:agents", "claude-code") as string[];
  assert.deepEqual(listedC(), ["orchestrator"], "the setting, before any query");
  await ask(c, { query: "q" });
  assert.deepEqual(listedC(), ["orchestrator"], "the setting wins over the init's list");
});

test("config:switch-model sets the model for the next query and announces it", async () => {
  const b = await load();
  b.bus.emit("config:switch-model", { id: "opus", provider: "", persist: false });
  assert.deepEqual(b.of("agent:info").at(-1), { name: "claude-code", version: "1.0", provider: "claude-code", model: "opus" });
  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--model"), "opus");

  b.bus.emit("config:switch-model", { id: "qwen", provider: "strata" });
  assert.match(b.of("ui:error")[0].message, /cannot use strata models/);
});

test("the model setting is used from the first query", async () => {
  const b = await load({ settings: { model: "haiku" } });
  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--model"), "haiku");
});

test("backend:models lists claude-code's models before it was ever activated", async () => {
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  const mod = await import(`${BRIDGE_URL}?t=${Date.now()}`);
  (mod.default as typeof bridge.default)(ctx);
  const listed = core.handlers.call("backend:models", "claude-code") as Array<{ id: string; provider: string }>;
  assert.deepEqual(listed.map((m) => m.id), ["opus", "sonnet", "haiku"]);
  assert.ok(listed.every((m) => m.provider === "claude-code"));
  assert.deepEqual(core.handlers.call("backend:models", "nope"), []);
});

test("the next query resumes the session; going back to a prompt resumes a fork just before it; the first prompt starts afresh", async () => {
  const b = await load();
  await ask(b, { query: "first" });
  await ask(b, { query: "second" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new", "the conversation goes on");
  await ask(b, { query: "third" });

  const prompts = () => b.bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;
  assert.deepEqual(prompts().map((p) => p.text), ["first", "second", "third"]);

  b.bus.emit("agent:rewind", { id: prompts()[2]!.id });
  assert.deepEqual(prompts().map((p) => p.text), ["first", "second"]);
  await ask(b, { query: "third, again" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new");
  assert.equal(flag(b.argv(), "--resume-session-at"), "u-second", "the last entry of the turn kept");
  assert.ok(b.argv().includes("--fork-session"), "the old transcript stays as it was");
  await ask(b, { query: "fourth" });
  assert.equal(flag(b.argv(), "--resume"), "sess-new-fork", "the fork goes on");
  assert.equal(flag(b.argv(), "--resume-session-at"), undefined);

  b.bus.emit("agent:rewind", { id: prompts()[0]!.id });
  assert.deepEqual(prompts(), []);
  await ask(b, { query: "first, again" });
  assert.equal(flag(b.argv(), "--resume"), undefined, "a fresh session");
  assert.equal(flag(b.argv(), "--resume-session-at"), undefined);
});

// ── Discovery, model labels and thinking levels ────────────────────

test("discovery replaces the fixed models and version, filters default/overflow, and keeps account data out", async () => {
  const b = await load({ discovery: "reply" });
  await waitForDiscovery(b);

  const listed = b.core.handlers.call("backend:models", "claude-code") as Array<{
    id: string;
    provider: string;
    label?: string;
    reasoningLevels?: string[];
  }>;
  assert.deepEqual(listed.map(({ id, label }) => [id, label]), [
    ["opus", "Opus 5.6"],
    ["sonnet", "Sonnet 4.5"],
    ["haiku", "Haiku 4.5"],
  ]);
  assert.ok(listed.every((model) => model.provider === "claude-code"));
  assert.deepEqual(listed[0]!.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(listed[2]!.reasoningLevels, undefined);
  assert.deepEqual(b.of("agent:info").at(-1), {
    name: "claude-code",
    version: "2.1.358",
    provider: "claude-code",
    model: "opus",
    label: "Opus 5.6",
  }, "the default entry is presented as the resolved Opus model, not 'Default (recommended)'");

  const retained = JSON.stringify({ listed, identities: b.of("agent:info") });
  assert.doesNotMatch(retained, /private-account|private-organization|stored_login|account/);

  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--thinking-display"), "summarized");
  assert.equal(flag(b.argv(), "--effort"), undefined, "default leaves --effort out");
  assert.equal(flag(b.argv(), "--model"), undefined, "the discovered default still leaves --model out");
});

test("discovered models and thinking still answer while claude-code is inactive", async () => {
  const b = await load({ discovery: "reply" });
  await waitForDiscovery(b);
  await b.core.handlers.call("backend:activate", "none", { persist: false });
  const listed = b.core.handlers.call("backend:models", "claude-code") as Array<{ id: string }>;
  assert.deepEqual(listed.map((model) => model.id), ["opus", "sonnet", "haiku"]);
  assert.equal(thinkingOf(b).supported, true);
  assert.deepEqual(thinkingOf(b).levels, ["default", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(b.core.handlers.call("backend:thinking", "unknown"), null);
});

test("the models setting still wins over discovery, and an unsupported level is omitted with one warning", async () => {
  const b = await load({
    discovery: "reply",
    settings: { models: ["haiku", "custom"], model: "haiku" },
  });
  await waitForDiscovery(b);
  const listed = b.core.handlers.call("backend:models", "claude-code") as Array<{ id: string; label?: string }>;
  assert.deepEqual(listed.map(({ id, label }) => [id, label]), [["haiku", "Haiku 4.5"], ["custom", undefined]]);
  assert.equal(b.of("agent:info").at(-1).label, "Haiku 4.5");
  assert.deepEqual(thinkingOf(b), { level: "default", levels: [], supported: false, perQuery: true });

  await ask(b, { query: "one", thinking: "high" });
  await ask(b, { query: "two", thinking: "high" });
  assert.equal(flag(b.argv(), "--effort"), undefined);
  const warnings = b.of("ui:info").filter((event) => /does not support thinking level high/.test(event.message));
  assert.equal(warnings.length, 1, "the same model and level warn only once");
});

test("thinking levels follow the selected model; default omits the flag and a chosen level passes it", async () => {
  const b = await load({ discovery: "reply" });
  await waitForDiscovery(b);
  assert.deepEqual(thinkingOf(b), {
    level: "default",
    levels: ["default", "low", "medium", "high", "xhigh", "max"],
    supported: true,
    perQuery: true,
  });

  b.bus.emit("config:set-thinking", { level: "high", persist: false } as never);
  await ask(b, { query: "high" });
  assert.equal(flag(b.argv(), "--effort"), "high");
  b.bus.emit("config:set-thinking", { level: "default", persist: false } as never);
  await ask(b, { query: "default" });
  assert.equal(flag(b.argv(), "--effort"), undefined);

  b.bus.emit("config:switch-model", { id: "sonnet", provider: "claude-code", persist: false } as never);
  assert.deepEqual(thinkingOf(b).levels, ["default", "low", "medium", "high"]);
  b.bus.emit("config:set-thinking", { level: "medium", persist: false } as never);
  await ask(b, { query: "medium" });
  assert.equal(flag(b.argv(), "--effort"), "medium");

  b.bus.emit("config:switch-model", { id: "haiku", provider: "claude-code", persist: false } as never);
  assert.deepEqual(thinkingOf(b), { level: "default", levels: [], supported: false, perQuery: true });
});

test("system/init corrects a stale discovery label and its levels for the next query", async () => {
  const b = await load({
    discovery: "reply",
    initModel: {
      value: "opus",
      resolvedModel: "claude-opus-5-7",
      displayName: "Opus 5.7",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
    },
  });
  await waitForDiscovery(b);
  await ask(b, { query: "first" });
  assert.equal(b.of("agent:info").at(-1).label, "Opus 5.7");
  assert.equal(b.of("agent:info").at(-1).model, "opus");
  assert.deepEqual(thinkingOf(b).levels, ["default", "low", "high"]);

  await ask(b, { query: "second", thinking: "high" });
  assert.equal(flag(b.argv(), "--effort"), "high");
});

test("system/init can identify a model absent from discovery without losing the answer", async () => {
  const b = await load({ initModel: "claude-opus-5-7" });
  await ask(b, { query: "q" });
  assert.equal(responseText(b), "echo: q");
  assert.deepEqual(b.of("agent:error"), []);
  assert.deepEqual(b.of("agent:info").at(-1), {
    name: "claude-code",
    version: "1.0",
    provider: "claude-code",
    model: "claude-opus-5-7",
  });
});

test("an agent run omits the session effort unless its key sets one; a plain run keeps it", async () => {
  const b = await load({ discovery: "reply" });
  await waitForDiscovery(b);
  b.bus.emit("config:set-thinking", { level: "high", persist: false } as never);

  await ask(b, { query: "agent default", agent: "orchestrator" });
  assert.equal(flag(b.argv(), "--effort"), undefined);
  assert.equal(flag(b.argv(), "--model"), undefined);
  await ask(b, { query: "agent low", agent: "orchestrator", thinking: "low" });
  assert.equal(flag(b.argv(), "--effort"), "low");
  await ask(b, { query: "plain" });
  assert.equal(flag(b.argv(), "--effort"), "high");
});

test("an unknown --thinking-display is retried without it and stays out of queries", async () => {
  const b = await load({ discovery: "unknown-option" });
  await waitForDiscovery(b);
  const probes = b.records().filter((record) => record.discovery && Array.isArray(record.argv));
  assert.equal(probes.length, 2);
  assert.equal(flag(probes[0]!.argv, "--thinking-display"), "summarized");
  assert.equal(flag(probes[1]!.argv, "--thinking-display"), undefined);

  await ask(b, { query: "q" });
  assert.equal(flag(b.argv(), "--thinking-display"), undefined);
  assert.equal(b.of("agent:info").at(-1).version, "2.1.358");
});

test("no discovery reply keeps the fixed models, version and query flags", async () => {
  const b = await load({ discovery: "none" });
  await waitFor(() => b.records().some((record) => record.discovery && record.stdinClosed));
  await ask(b, { query: "q" });
  const listed = b.core.handlers.call("backend:models", "claude-code") as Array<{ id: string }>;
  assert.deepEqual(listed.map((model) => model.id), ["opus", "sonnet", "haiku"]);
  assert.equal(b.of("agent:info").at(-1).version, "1.0");
  assert.equal(flag(b.argv(), "--thinking-display"), undefined);
  assert.deepEqual(thinkingOf(b), { level: "default", levels: [], supported: false, perQuery: true });
});

test("a discovery error keeps the old behavior without surfacing account or probe output", async () => {
  const b = await load({ discovery: "error" });
  await waitFor(() => b.records().some((record) => record.discovery && record.stdinClosed));
  await ask(b, { query: "q" });
  assert.equal(responseText(b), "echo: q");
  assert.deepEqual(b.of("agent:error"), []);
  assert.equal(b.of("agent:info").at(-1).version, "1.0");
  assert.equal(flag(b.argv(), "--thinking-display"), undefined);
});

test("discovery stops after five seconds and the next query uses the fallback", async () => {
  const started = Date.now();
  const b = await load({ discovery: "timeout" });
  await waitFor(() => b.records().some((record) => record.discovery && record.stopped === "SIGTERM"), 7000);
  assert.ok(Date.now() - started >= 4500, "the probe is not cut off early");
  await ask(b, { query: "q" });
  assert.equal(responseText(b), "echo: q");
  assert.equal(b.of("agent:info").at(-1).version, "1.0");
  assert.equal(flag(b.argv(), "--thinking-display"), undefined);
});

test("suggest-command-mcp.js answers MCP over stdio: initialize, tools/list, tools/call", async () => {
  const proc = spawn(process.execPath, [SUGGEST_SERVER], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: proc.stdout! })[Symbol.asyncIterator]();
  const rpc = async (message: Record<string, unknown>) => {
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    return JSON.parse((await replies.next()).value as string);
  };
  try {
    const init = await rpc({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await rpc({ id: 2, method: "tools/list" });
    assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), ["suggest_command"]);
    assert.deepEqual(list.result.tools[0].inputSchema.required, ["command"]);
    const called = await rpc({ id: 3, method: "tools/call", params: { name: "suggest_command", arguments: { command: "ls\n-la" } } });
    assert.deepEqual(called.result, { content: [{ type: "text", text: "Will place at the shell prompt: ls -la" }] });
    const cleared = await rpc({ id: 4, method: "tools/call", params: { name: "suggest_command", arguments: { command: "" } } });
    assert.equal(cleared.result.content[0].text, "Cleared pending command suggestion.");
    const unknown = await rpc({ id: 5, method: "resources/list" });
    assert.equal(unknown.error.code, -32601);
  } finally {
    proc.kill();
  }
});
