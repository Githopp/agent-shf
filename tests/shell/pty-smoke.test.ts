/**
 * End-to-end PTY smoke test: spawn each installed shell under its strategy's
 * generated rc, run a single command, and assert that all three OSC markers
 * (PROMPT/PREEXEC/READY) appeared somewhere in the stream.
 *
 * This is intentionally minimal — we only assert markers fire, not what they
 * carry. Content of PREEXEC depends on history populating, fish prompt
 * rendering depends on TTY handshake, etc. — those are environment concerns
 * outside our regression scope. Skip cleanly when a shell isn't installed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pty from "node-pty";
import { EventBus } from "../../src/core/event-bus.js";
import { OutputParser } from "../../src/shell/output-parser.js";
import { bashStrategy } from "../../src/shell/strategies/bash.js";
import { zshStrategy } from "../../src/shell/strategies/zsh.js";
import { fishStrategy } from "../../src/shell/strategies/fish.js";
import type { ShellStrategy } from "../../src/shell/strategies/index.js";
import { findShell } from "../fixtures/find-shell.js";

const SHELLS = [bashStrategy, zshStrategy, fishStrategy].map((strategy: ShellStrategy) => ({ strategy }));

// Kill the whole group: a surviving subshell holds the pty open and hangs the run.
function killGroup(term: pty.IPty): void {
  try { process.kill(-term.pid, "SIGKILL"); } catch { /* already gone */ }
  try { term.kill(); } catch { /* noop */ }
}

interface SmokeResult {
  data: string;
  reason: "all-markers" | "timeout" | "exit";
}

/** The exit status each prompt marker in `data` carried, in order. */
function promptStatuses(data: string): string[] {
  return [...data.matchAll(/\x1b\]9999;id=smoketest;PROMPT(?:;(\d*))?\x07/g)].map((m) => m[1] ?? "");
}

function smokeRun(shellBin: string, strategy: ShellStrategy, timeoutMs: number, command = "true"): Promise<SmokeResult> {
  const tmpDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-pty-smoke-"));
  const userHome = process.env.HOME || os.homedir();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }

  const cfg = strategy.prepareSpawn({
    tmpDirRoot,
    instanceTag: "id=smoketest",
    showIndicator: false,
    userHome,
    env,
  });
  Object.assign(env, cfg.envOverrides);

  const term = pty.spawn(shellBin, cfg.args, {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: userHome,
    env,
  });

  return new Promise((resolve) => {
    let data = "";
    let commandSent = false;
    let done = false;

    const PREEXEC = /\x1b\]9997;id=smoketest;[^\x07]*\x07/;
    const READY = /\x1b\]9998;id=smoketest;READY\x07/;

    const cleanup = (reason: SmokeResult["reason"]): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup(term);
      fs.rmSync(tmpDirRoot, { recursive: true, force: true });
      if (cfg.tmpDir && cfg.tmpDir !== tmpDirRoot) {
        try { fs.rmSync(cfg.tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
      }
      resolve({ data, reason });
    };

    const timer = setTimeout(() => cleanup("timeout"), timeoutMs);

    term.onData((chunk) => {
      data += chunk;
      const promptCount = promptStatuses(data).length;

      // First PROMPT means the initial prompt is up — send the command.
      if (!commandSent && promptCount >= 1) {
        commandSent = true;
        term.write(`${command}\r`);
      }

      // The prompt after our command (it carries the command's status), and
      // the other two markers.
      if (commandSent && promptCount >= 2 && PREEXEC.test(data) && READY.test(data)) {
        cleanup("all-markers");
      }
    });

    term.onExit(() => cleanup("exit"));
  });
}

for (const spec of SHELLS) {
  const bin = findShell(spec.strategy.name);
  const skipReason = bin === null ? `${spec.strategy.name} not installed on this host` : false;

  test(`${spec.strategy.name}: live PTY emits PROMPT, PREEXEC, and READY markers`, { timeout: 20000, skip: skipReason }, async () => {
    const { data, reason } = await smokeRun(bin!, spec.strategy, 15000);

    const promptOk = promptStatuses(data).length > 0;
    const preexecOk = /\x1b\]9997;id=smoketest;[^\x07]*\x07/.test(data);
    const readyOk = /\x1b\]9998;id=smoketest;READY\x07/.test(data);

    const detail = `reason=${reason}\nPROMPT seen: ${promptOk}\nPREEXEC seen: ${preexecOk}\nREADY seen: ${readyOk}\n--- captured (first 1KB) ---\n${data.slice(0, 1024)}`;

    assert.ok(promptOk, `PROMPT (OSC 9999) never observed\n${detail}`);
    assert.equal(promptStatuses(data).at(-1), "0", `the prompt after \`true\` carries status 0\n${detail}`);
    assert.ok(preexecOk, `PREEXEC (OSC 9997) never observed\n${detail}`);
    assert.ok(readyOk, `READY (OSC 9998) never observed\n${detail}`);
  });

  // (`true` → 0 is checked by the marker test above.)
  test(`${spec.strategy.name}: the prompt marker carries the command's exit status`, { timeout: 30000, skip: skipReason }, async () => {
    const { data, reason } = await smokeRun(bin!, spec.strategy, 25000, "false");
    const statuses = promptStatuses(data);
    assert.equal(statuses.at(-1), "1",
      `after \`false\`: statuses ${JSON.stringify(statuses)} (reason=${reason})\n${data.slice(0, 1024)}`);
  });

  /** Regression: a `%` in a folder's name went out raw and was read as an
   *  encoding: `100%` ended agent-sh, `a%20b` became `a b`. */
  for (const name of ["100%", "a%20b", "with space"]) {
    test(`${spec.strategy.name}: cd into a folder named "${name}" is followed`, { timeout: 30000, skip: skipReason }, async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-cwd-")));
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      try {
        const { data, reason } = await smokeRun(bin!, spec.strategy, 25000, `cd '${dir}'`);
        const parser = new OutputParser(new EventBus(), "/start", "id=smoketest");
        for (const [marker] of data.matchAll(/\x1b\]7;[^\x07\x1b]*(?:\x07|\x1b\\)/g)) parser.processData(marker);
        assert.equal(parser.getCwd(), dir, `reason=${reason}\n${data.slice(0, 1024)}`);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  /**
   * Regression: bash's DEBUG-trap integration used to fire PREEXEC during
   * rcfile sourcing (before readline loaded history), emitting `9997;;` with
   * an empty body. zsh/fish use native preexec hooks that only fire on real
   * commands. This test forces HISTFILE=/dev/null so bash's `history 1`
   * returns empty — without the strategy guard, the spurious marker leaks
   * out and the count below comes in at 2 instead of 1.
   */
  test(`${spec.strategy.name}: no PREEXEC before user enters a command`, { timeout: 20000, skip: skipReason }, async () => {
    const counts = await preexecCountRun(bin!, spec.strategy, 15000);
    assert.equal(
      counts.beforeCommand, 0,
      `expected zero PREEXEC before any command, got ${counts.beforeCommand}\n--- captured ---\n${counts.data.slice(0, 1024)}`,
    );
    assert.equal(
      counts.total, 1,
      `expected exactly one PREEXEC after \`true\`, got ${counts.total}\n--- captured ---\n${counts.data.slice(0, 1024)}`,
    );
  });
}

interface PreexecCounts { beforeCommand: number; total: number; data: string }

/** Wait for READY, drain an idle window, count PREEXECs at that point, then
 *  send `true` and wait for a new PREEXEC. The pre-command count isolates
 *  spurious emissions from the legitimate one. */
function preexecCountRun(shellBin: string, strategy: ShellStrategy, timeoutMs: number): Promise<PreexecCounts> {
  const tmpDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-pty-preexec-"));
  const userHome = process.env.HOME || os.homedir();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // Force an empty history list so the bash bug — `history 1` returning ""
  // and yielding an empty PREEXEC body — actually triggers under CI/local
  // shells that have populated history files. Harmless on zsh/fish.
  env.HISTFILE = "/dev/null";
  env.HISTSIZE = "0";
  env.HISTFILESIZE = "0";

  const cfg = strategy.prepareSpawn({
    tmpDirRoot, instanceTag: "id=preexec", showIndicator: false, userHome, env,
  });
  Object.assign(env, cfg.envOverrides);

  const term = pty.spawn(shellBin, cfg.args, {
    name: "xterm-256color", cols: 80, rows: 24, cwd: userHome, env,
  });

  return new Promise((resolve) => {
    let data = "";
    let beforeCommand = -1;
    let commandSent = false;
    let done = false;
    const PREEXEC = /\x1b\]9997;id=preexec;[^\x07]*\x07/g;
    const READY = /\x1b\]9998;id=preexec;READY\x07/;
    let idleTimer: NodeJS.Timeout | null = null;

    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      if (idleTimer) clearTimeout(idleTimer);
      killGroup(term);
      fs.rmSync(tmpDirRoot, { recursive: true, force: true });
      if (cfg.tmpDir && cfg.tmpDir !== tmpDirRoot) {
        try { fs.rmSync(cfg.tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
      }
      resolve({ beforeCommand: Math.max(0, beforeCommand), total: (data.match(PREEXEC) ?? []).length, data });
    };
    const killTimer = setTimeout(finish, timeoutMs);

    term.onData((chunk) => {
      data += chunk;
      // First READY = prompt rendered. Drain 800ms idle to let any spurious
      // emissions arrive, then snapshot the count before sending.
      if (beforeCommand < 0 && !idleTimer && READY.test(data)) {
        idleTimer = setTimeout(() => {
          if (done) return;
          beforeCommand = (data.match(PREEXEC) ?? []).length;
          commandSent = true;
          term.write("true\r");
        }, 800);
      }
      if (commandSent && (data.match(PREEXEC) ?? []).length > beforeCommand) {
        finish();
      }
    });
    term.onExit(() => finish());
  });
}

/**
 * Regression: in bash, Enter on an empty line runs no command, but the DEBUG
 * trap fired for the first PROMPT_COMMAND function and reported it (e.g.
 * `__agent_sh_save_status`, or starship's hook) as a command the user ran.
 */
for (const spec of SHELLS) {
  const bin = findShell(spec.strategy.name);
  test(`${spec.strategy.name}: Enter on an empty line reports no command`, { timeout: 20000, skip: bin === null ? `${spec.strategy.name} not installed on this host` : false }, async () => {
    const data = await emptyEnterRun(bin!, spec.strategy, 15000);
    const preexecs = data.match(/\x1b\]9997;id=empty;[^\x07]*\x07/g) ?? [];
    assert.deepEqual(preexecs.map((m) => m.slice(14, -1)), [], `--- captured ---\n${data.slice(0, 1024)}`);
  });
}

/** Wait for the prompt, press Enter on the empty line, wait for the next prompt. */
function emptyEnterRun(shellBin: string, strategy: ShellStrategy, timeoutMs: number): Promise<string> {
  const tmpDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-pty-empty-"));
  const userHome = process.env.HOME || os.homedir();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  const cfg = strategy.prepareSpawn({ tmpDirRoot, instanceTag: "id=empty", showIndicator: false, userHome, env });
  Object.assign(env, cfg.envOverrides);
  const term = pty.spawn(shellBin, cfg.args, { name: "xterm-256color", cols: 80, rows: 24, cwd: userHome, env });

  return new Promise((resolve) => {
    let data = "";
    let done = false;
    let entered = false;
    const READY = /\x1b\]9998;id=empty;READY\x07/g;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      killGroup(term);
      fs.rmSync(tmpDirRoot, { recursive: true, force: true });
      if (cfg.tmpDir && cfg.tmpDir !== tmpDirRoot) {
        try { fs.rmSync(cfg.tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
      }
      resolve(data);
    };
    const killTimer = setTimeout(finish, timeoutMs);
    term.onData((chunk) => {
      data += chunk;
      const readies = (data.match(READY) ?? []).length;
      if (!entered && readies >= 1) {
        entered = true;
        setTimeout(() => { if (!done) term.write("\r"); }, 800);
      } else if (entered && readies >= 2) {
        setTimeout(finish, 300);
      }
    });
    term.onExit(() => finish());
  });
}
