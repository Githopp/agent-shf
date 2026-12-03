import test from "node:test";
import assert from "node:assert/strict";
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
