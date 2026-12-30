import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createCore } from "../../src/core/index.js";
import activateShellContext from "../../src/shell/shell-context.js";
import { setSessionOverlay, clearSessionOverlay } from "../../src/core/settings.js";

function setup(): { core: ReturnType<typeof createCore> } {
  const core = createCore({});
  const ctx = core.extensionContext({ quit: () => {} });
  (ctx as { shell?: unknown }).shell = {}; // shell frontend: the agent shares the user's cwd
  activateShellContext(ctx);
  return { core };
}

function captureQueryContext(core: ReturnType<typeof createCore>): string {
  return String(core.handlers.call("query-context:build") ?? "");
}

test("<cwd> is emitted only under the shell frontend (ctx.shell present)", () => {
  const peer = createCore({});
  const peerCtx = peer.extensionContext({ quit: () => {} });
  (peerCtx as { shell?: unknown }).shell = {};
  activateShellContext(peerCtx);
  assert.match(captureQueryContext(peer), /<cwd>/);

  const companion = createCore({});
  const compCtx = companion.extensionContext({ quit: () => {} });
  activateShellContext(compCtx); // no ctx.shell → agent keeps its own fixed cwd
  assert.doesNotMatch(captureQueryContext(companion), /<cwd>/);
});

// ── The folder a prompt works in ─────────────────────────────────

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A git project with a subfolder: the paths os.tmpdir() really leads to. */
function gitProject(): { root: string; sub: string } {
  const dir = tmp("shell-context-repo-");
  assert.equal(spawnSync("git", ["init", "-q", dir], { encoding: "utf8" }).status, 0, "git init");
  const root = fs.realpathSync(dir);
  const sub = path.join(root, "src");
  fs.mkdirSync(sub);
  return { root, sub };
}

/** What `<name>…</name>` says, or null when the text has none. */
function tag(text: string, name: string): string | null {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1] ?? null;
}

test("<cwd> before any prompt is the git root of the folder the shell is in", () => {
  const { root, sub } = gitProject();
  try {
    const { core } = setup();
    core.bus.emit("shell:cwd-change", { cwd: sub });
    assert.equal(tag(captureQueryContext(core), "cwd"), root);
    assert.equal(core.handlers.call("cwd"), root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a prompt opened in a subfolder works in the repository root, and says where the shell is", () => {
  const { root, sub } = gitProject();
  try {
    const { core } = setup();
    core.bus.emit("shell:cwd-change", { cwd: sub });
    core.bus.emit("input-mode:activate", { id: "agent", key: ">" });
    const text = captureQueryContext(core);
    assert.equal(tag(text, "cwd"), root);
    assert.equal(tag(text, "shell_cwd"), sub);
    assert.equal(core.handlers.call("cwd"), root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a later cd moves <shell_cwd> only: the prompt's folder stays", () => {
  const { root, sub } = gitProject();
  const deep = path.join(sub, "deep");
  fs.mkdirSync(deep);
  try {
    const { core } = setup();
    core.bus.emit("shell:cwd-change", { cwd: sub });
    core.bus.emit("input-mode:activate", { id: "agent", key: "?" });
    core.bus.emit("shell:cwd-change", { cwd: deep });
    const text = captureQueryContext(core);
    assert.equal(tag(text, "cwd"), root);
    assert.equal(tag(text, "shell_cwd"), deep);
    assert.equal(core.handlers.call("cwd"), root, "tool calls stay in the folder the prompt opened in");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("outside a repository the folder itself is the project, and <shell_cwd> is left out when the shell is there", () => {
  const dir = tmp("shell-context-plain-");
  try {
    const plain = fs.realpathSync(dir);
    const { core } = setup();
    core.bus.emit("shell:cwd-change", { cwd: plain });
    assert.equal(tag(captureQueryContext(core), "cwd"), plain, "before any prompt");
    core.bus.emit("input-mode:activate", { id: "agent", key: ">" });
    const text = captureQueryContext(core);
    assert.equal(tag(text, "cwd"), plain);
    assert.equal(tag(text, "shell_cwd"), null, "the shell is where the agent works");
    assert.equal(core.handlers.call("cwd"), plain);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a shell in the agent's folder through a symlink shows no <shell_cwd>: same folder, other spelling", () => {
  const { root } = gitProject();
  const linkDir = fs.realpathSync(tmp("shell-context-link-"));
  const link = path.join(linkDir, "repo-through-link");
  fs.symlinkSync(root, link, "dir");
  try {
    assert.notEqual(link, root, "the shell's spelling of the folder differs");
    const { core } = setup();
    core.bus.emit("shell:cwd-change", { cwd: link });
    core.bus.emit("input-mode:activate", { id: "agent", key: ">" });
    const text = captureQueryContext(core);
    assert.equal(tag(text, "cwd"), root, "the agent's folder is the real one");
    assert.equal(tag(text, "shell_cwd"), null, "the shell is in that same folder");
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("user shell command lands in <shell_events> on next query-context", () => {
  const { core } = setup();
  core.bus.emit("shell:command-done", {
    command: "ls",
    output: "file1\nfile2",
    cwd: "/work",
    exitCode: 0,
  });
  const ctxText = captureQueryContext(core);
  assert.match(ctxText, /<shell_events>/);
  assert.match(ctxText, /\$ ls/);
  assert.match(ctxText, /file1/);
});

test("agent-invoked shell command is NOT injected", () => {
  const { core } = setup();
  core.bus.emit("shell:agent-exec-start", {});
  core.bus.emit("shell:command-done", {
    command: "ls",
    output: "agent_run",
    cwd: "/work",
    exitCode: 0,
  });
  core.bus.emit("shell:agent-exec-done", {});
  const ctxText = captureQueryContext(core);
  assert.doesNotMatch(ctxText, /<shell_events>/);
  assert.doesNotMatch(ctxText, /agent_run/);
});

test("shell:user-exec-exclude-next omits the next command from <shell_events>", () => {
  const { core } = setup();
  core.bus.emit("shell:user-exec-exclude-next", {});
  core.bus.emit("shell:command-done", {
    command: "cat ~/.secret",
    output: "topsecret",
    cwd: "/work",
    exitCode: 0,
  });
  const ctxText = captureQueryContext(core);
  assert.doesNotMatch(ctxText, /topsecret/);
  assert.doesNotMatch(ctxText, /cat ~\/.secret/);
});

test("exclude-next flag is one-shot — the command after it IS injected", () => {
  const { core } = setup();
  core.bus.emit("shell:user-exec-exclude-next", {});
  core.bus.emit("shell:command-done", {
    command: "cat ~/.secret",
    output: "topsecret",
    cwd: "/work",
    exitCode: 0,
  });
  core.bus.emit("shell:command-done", {
    command: "ls",
    output: "public",
    cwd: "/work",
    exitCode: 0,
  });
  const ctxText = captureQueryContext(core);
  assert.doesNotMatch(ctxText, /topsecret/);
  assert.match(ctxText, /public/);
});

// ── Fresh conversations (shellHistoryWindow) ──────────────────────

function withWindow(window: number, fn: () => Promise<void> | void): () => Promise<void> {
  return async () => {
    setSessionOverlay({ shellHistoryWindow: window });
    try { await fn(); } finally { clearSessionOverlay("shellHistoryWindow"); }
  };
}

function run(core: ReturnType<typeof createCore>, ...commands: string[]): void {
  for (const command of commands) {
    core.bus.emit("shell:command-done", { command, output: `out of ${command}`, cwd: "/work", exitCode: 0 });
  }
}

function withTwoBackends(core: ReturnType<typeof createCore>): (name: string) => Promise<unknown> {
  for (const name of ["pi", "claude-code"]) {
    core.bus.emit("agent:register-backend", { name, kill: () => {} });
  }
  return (name) => Promise.resolve(core.handlers.call("backend:activate", name, { persist: false }));
}

test("a backend switched to gets the recent commands the previous backend already saw", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("pi");
  run(core, "make", "ls");
  assert.match(captureQueryContext(core), /\$ make[\s\S]*\$ ls/);
  assert.doesNotMatch(captureQueryContext(core), /<shell_events>/, "the same conversation gets nothing twice");

  await activate("claude-code");
  const switched = captureQueryContext(core);
  assert.match(switched, /\$ make/, "claude-code's conversation never saw make");
  assert.match(switched, /\$ ls/);

  run(core, "git status");
  const next = captureQueryContext(core);
  assert.match(next, /\$ git status/);
  assert.doesNotMatch(next, /\$ make/, "after that, only new commands");
}));

test("a backend that answered before gets the commands it missed, and not the ones it saw", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("pi");
  run(core, "make");
  assert.match(captureQueryContext(core), /\$ make/, "pi's first query starts at the recent window");
  run(core, "ls");
  await activate("claude-code");
  assert.match(captureQueryContext(core), /\$ make[\s\S]*\$ ls/, "claude-code's conversation never saw them");
  run(core, "git status");
  await activate("pi");
  const back = captureQueryContext(core);
  assert.match(back, /\$ ls[\s\S]*\$ git status/, "what pi missed while claude-code answered");
  assert.doesNotMatch(back, /\$ make/, "pi's conversation already had make");
}));

test("agent:reset-session resets the backend answering then, and leaves the other one's place", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("pi");
  run(core, "make");
  assert.match(captureQueryContext(core), /\$ make/);
  await activate("claude-code");
  run(core, "ls");
  assert.match(captureQueryContext(core), /\$ make[\s\S]*\$ ls/, "claude-code's first query gets the window");
  await activate("pi");
  core.bus.emit("agent:reset-session", {}); // pi answers now: its conversation starts over
  const reset = captureQueryContext(core);
  assert.match(reset, /\$ make[\s\S]*\$ ls/, "pi's new conversation gets the recent commands again");
  run(core, "git status");
  await activate("claude-code");
  const other = captureQueryContext(core);
  assert.match(other, /\$ git status/, "claude-code gets what it missed");
  assert.doesNotMatch(other, /\$ make|\$ ls/, "claude-code kept what its conversation saw");
}));

test("history off marks the commands as seen for the backend asking, and for no other", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("pi");
  run(core, "make");
  core.handlers.call("shell:skip-history-once");
  const hidden = captureQueryContext(core);
  assert.doesNotMatch(hidden, /<shell_events>/, "the folder agent is not shown the command");
  assert.doesNotMatch(hidden, /\$ make/);
  run(core, "ls");
  assert.match(captureQueryContext(core), /\$ ls/, "later commands still come");
  await activate("claude-code");
  assert.match(captureQueryContext(core), /\$ make[\s\S]*\$ ls/, "claude-code's conversation never saw them");
  await activate("pi");
  assert.doesNotMatch(captureQueryContext(core), /<shell_events>/, "pi's conversation had them, history off or not");
}));

test("shell:show-last-command-once shows the last command with history off, that one only and once", withWindow(10, () => {
  const { core } = setup();
  run(core, "cat secret.txt", "make");
  core.handlers.call("shell:show-last-command-once");
  core.handlers.call("shell:skip-history-once");
  const shown = captureQueryContext(core);
  assert.match(shown, /\$ make/, "the command the question is about");
  assert.doesNotMatch(shown, /secret/, "the others stay hidden");
  run(core, "ls");
  core.handlers.call("shell:skip-history-once");
  assert.doesNotMatch(captureQueryContext(core), /<shell_events>/, "the next question is an ordinary one");
}));

test("shell:show-last-command-once shows it once with history on, also with a window of 0", withWindow(0, () => {
  const { core } = setup();
  run(core, "make");
  core.handlers.call("shell:show-last-command-once");
  assert.equal(captureQueryContext(core).match(/\$ make/g)?.length, 1);
  assert.doesNotMatch(captureQueryContext(core), /\$ make/);
}));

test("a fresh conversation starts with at most shellHistoryWindow commands", withWindow(2, () => {
  const { core } = setup();
  run(core, "one", "two", "three", "four");
  const first = captureQueryContext(core);
  assert.doesNotMatch(first, /\$ one|\$ two/);
  assert.match(first, /\$ three[\s\S]*\$ four/);
}));

test("agent:reset-session gives the new conversation the recent commands again", withWindow(10, () => {
  const { core } = setup();
  run(core, "cargo build");
  assert.match(captureQueryContext(core), /cargo build/);
  core.bus.emit("agent:reset-session", {});
  assert.match(captureQueryContext(core), /cargo build/);
}));

test("shellHistoryWindow 0: a fresh conversation starts with no earlier commands", withWindow(0, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("pi");
  run(core, "old");
  assert.doesNotMatch(captureQueryContext(core), /\$ old/);
  run(core, "new");
  assert.match(captureQueryContext(core), /\$ new/, "commands since the last query still come");
  await activate("claude-code");
  assert.doesNotMatch(captureQueryContext(core), /<shell_events>/);
}));

test("agents of one backend have independent shell cursors: + gets what - already saw", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("claude-code");
  run(core, "make");
  assert.match(callWith(core, { agent: "" }), /\$ make/, "the plain conversation sees make");
  const plus = callWith(core, { agent: "orchestrator" });
  assert.match(plus, /\$ make/, "the orchestrator's first conversation gets the recent window too");

  run(core, "ls");
  const plainNext = callWith(core, { agent: "" });
  assert.match(plainNext, /\$ ls/);
  assert.doesNotMatch(plainNext, /\$ make/, "the plain conversation already saw make");
  const plusNext = callWith(core, { agent: "orchestrator" });
  assert.match(plusNext, /\$ ls/);
  assert.doesNotMatch(plusNext, /\$ make/, "the orchestrator saw make on its first query");

  const another = callWith(core, { agent: "reviewer" });
  assert.match(another, /\$ make[\s\S]*\$ ls/, "a different agent is another new conversation");
}));

test("a targeted reset clears only that agent's shell cursor", withWindow(10, async () => {
  const { core } = setup();
  const activate = withTwoBackends(core);
  await activate("claude-code");
  run(core, "make");
  assert.match(callWith(core, { agent: "" }), /\$ make/);
  assert.match(callWith(core, { agent: "orchestrator" }), /\$ make/);
  run(core, "ls");

  core.bus.emit("agent:reset-session", { reason: "new", agent: "orchestrator" });
  const reset = callWith(core, { agent: "orchestrator" });
  assert.match(reset, /\$ make[\s\S]*\$ ls/, "the reset agent gets the recent window again");
  const plain = callWith(core, { agent: "" });
  assert.match(plain, /\$ ls/);
  assert.doesNotMatch(plain, /\$ make/, "the plain agent's cursor was left alone");
}));

// ── Terminal-only queries (the `?` key, no tools) ─────────────────

function numbered(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

function callWith(core: ReturnType<typeof createCore>, ...args: unknown[]): string {
  return String(core.handlers.call("query-context:build", ...args) ?? "");
}

test("a terminal-only query sees every line of a long output and no read_file hint", () => {
  const { core } = setup();
  core.bus.emit("shell:command-done", { command: "cat data.txt", output: numbered("row", 80), cwd: "/work", exitCode: 0 });
  const text = callWith(core, { terminalOnly: true });
  for (let i = 1; i <= 80; i++) assert.ok(text.includes(`row ${i}`), `line row ${i} is missing`);
  assert.doesNotMatch(text, /read_file/);
});

test("an ordinary query still gets the spill stub with the read_file hint", () => {
  const { core } = setup();
  core.bus.emit("shell:command-done", { command: "cat data.txt", output: numbered("row", 80), cwd: "/work", exitCode: 0 });
  const text = callWith(core);
  assert.match(text, /read_file/);
  assert.doesNotMatch(text, /row 40\b/);
});

test("a terminal-only query spends its line budget on the newest command first", () => {
  const { core } = setup();
  setSessionOverlay({ shellTerminalOnlyLines: 50 });
  try {
    core.bus.emit("shell:command-done", { command: "first", output: numbered("old", 40), cwd: "/work", exitCode: 0 });
    core.bus.emit("shell:command-done", { command: "second", output: numbered("new", 40), cwd: "/work", exitCode: 0 });
    const text = callWith(core, { terminalOnly: true });
    for (let i = 1; i <= 40; i++) assert.ok(text.includes(`new ${i}\n`), `the newest command arrives whole (new ${i})`);
    for (let i = 1; i <= 10; i++) assert.ok(text.includes(`old ${i}\n`), `the older one keeps its head (old ${i})`);
    for (let i = 31; i <= 40; i++) assert.ok(text.includes(`old ${i}\n`), `and its tail (old ${i})`);
    for (let i = 11; i <= 30; i++) {
      assert.doesNotMatch(text, new RegExp(`old ${i}\\n`), `the older one's middle is left out (old ${i})`);
    }
    assert.match(text, /\[\.\.\. 20 lines not shown here/);
    assert.ok(text.indexOf("$ first") < text.indexOf("$ second"), "commands stay oldest first");
    assert.doesNotMatch(text, /read_file/);
  } finally {
    clearSessionOverlay("shellTerminalOnlyLines");
  }
});

test("a string argument (an older host's query) is not a terminal-only query", () => {
  const { core } = setup();
  core.bus.emit("shell:command-done", { command: "cat data.txt", output: numbered("row", 80), cwd: "/work", exitCode: 0 });
  const text = callWith(core, "hello");
  assert.match(text, /read_file/);
  assert.doesNotMatch(text, /row 40\b/);
});
