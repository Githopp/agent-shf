import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { stripAnsi } from "./ansi.js";

// Node reports a missing cwd as `spawn <binary> ENOENT` — disambiguate.
function explainSpawnError(err: NodeJS.ErrnoException, cwd: string): string {
  if (err.code === "ENOENT" && !existsSync(cwd)) {
    return `cwd no longer exists: ${cwd} (${err.message})`;
  }
  return err.message;
}

let cachedBashPath: string | null | undefined;

/** Resolve a usable bash binary, or null if none is on PATH.
 *  Unix: canonical locations first, then a PATH probe (NixOS ships no
 *  `/bin/bash` — `/bin` holds only `sh`).
 *  Windows: probe via `where bash` so Git Bash users keep working. */
export function findBash(): string | null {
  if (cachedBashPath !== undefined) return cachedBashPath;
  if (process.platform !== "win32") {
    for (const p of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"]) {
      if (existsSync(p)) {
        cachedBashPath = p;
        return cachedBashPath;
      }
    }
    // Not in a canonical location — resolve from PATH (packaged environments
    // such as Nix provide bash there).
    const r = spawnSync("bash", ["-c", ":"], { encoding: "utf-8" });
    cachedBashPath = r.status === 0 ? "bash" : null;
    return cachedBashPath;
  }
  const r = spawnSync("where", ["bash"], { encoding: "utf-8" });
  cachedBashPath = r.status === 0 ? r.stdout.split(/\r?\n/)[0]!.trim() || null : null;
  return cachedBashPath;
}

/** How long output may still arrive after the process exited (a background
 *  job holding the pipe open is not waited for longer). */
const DRAIN_GRACE = 250;

/**
 * Settle a run once the process exited and its output was read: 'exit' can
 * come before the last output, which would then be missing from the result.
 * `onExit` runs at the exit, `finish` once both streams closed (or
 * DRAIN_GRACE after the exit).
 */
function onExitDrained(
  child: ChildProcess,
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
  finish: () => void,
): void {
  let exited = false;
  let finished = false;
  let grace: NodeJS.Timeout | undefined;
  const streams = [child.stdout, child.stderr].filter((s): s is NonNullable<typeof s> => !!s);
  let open = streams.length;
  const done = () => {
    if (finished) return;
    finished = true;
    clearTimeout(grace);
    finish();
  };
  for (const s of streams) {
    s.once("close", () => {
      open--;
      if (exited && open <= 0) done();
    });
  }
  child.on("exit", (code, signal) => {
    exited = true;
    onExit(code, signal);
    if (open <= 0) done();
    else grace = setTimeout(done, DRAIN_GRACE);
  });
}

const DEFAULT_TIMEOUT = 60_000;
const DEFAULT_MAX_OUTPUT = 256 * 1024; // 256KB

export interface ExecutorSession {
  id: string;
  command: string;
  output: string;          // accumulated, ANSI-stripped
  exitCode: number | null;
  done: boolean;
  truncated: boolean;
  /** True when the binary couldn't be launched (ENOENT, EACCES). Lets callers
   *  distinguish "tool missing" from "tool ran and exited with -1". */
  spawnFailed: boolean;
  process: ChildProcess | null;
  resolve?: () => void;
}


/**
 * Spawn a command in an isolated child process with piped I/O.
 * Does NOT use the user's PTY — completely separate process.
 */
export function executeCommand(opts: {
  command: string;
  cwd: string;
  env?: Record<string, string>;
  timeout?: number;
  maxOutputBytes?: number;
  onOutput?: (chunk: string) => void;
}): { session: ExecutorSession; done: Promise<void> } {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  const maxOutput = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

  const session: ExecutorSession = {
    id: "",
    command: opts.command,
    output: "",
    exitCode: null,
    done: false,
    truncated: false,
    spawnFailed: false,
    process: null,
  };

  const done = new Promise<void>((resolve) => {
    session.resolve = resolve;
  });

  // Build env — filter undefined values
  const env: Record<string, string> = {};
  const source = opts.env ?? process.env;
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) env[k] = v;
  }

  const bashPath = findBash();
  let child: ChildProcess;
  try {
    if (!bashPath) throw new Error("bash not found on PATH");
    child = spawn(bashPath, ["-c", opts.command], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: opts.cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  } catch (err) {
    session.exitCode = -1;
    session.spawnFailed = true;
    const msg = err instanceof Error
      ? explainSpawnError(err as NodeJS.ErrnoException, opts.cwd)
      : String(err);
    session.output = `Failed to spawn: ${msg}`;
    session.done = true;
    session.resolve?.();
    return { session, done };
  }

  session.process = child;

  const handleText = (raw: string) => {
    if (!raw) return;
    const clean = stripAnsi(raw);
    session.output += clean;
    if (session.output.length > maxOutput) {
      session.output = session.output.slice(-maxOutput);
      session.truncated = true;
    }
    opts.onOutput?.(raw);
  };

  const outDecoder = new StringDecoder("utf-8");
  const errDecoder = new StringDecoder("utf-8");
  child.stdout?.on("data", (d: Buffer) => handleText(outDecoder.write(d)));
  child.stderr?.on("data", (d: Buffer) => handleText(errDecoder.write(d)));
  child.stdout?.on("end", () => handleText(outDecoder.end()));
  child.stderr?.on("end", () => handleText(errDecoder.end()));

  let cancelKill: (() => void) | undefined;
  const timer = setTimeout(() => {
    if (!session.done) {
      cancelKill = killSession(session);
    }
  }, timeout);

  onExitDrained(child, (code, signal) => {
    clearTimeout(timer);
    cancelKill?.();
    session.exitCode = code ?? (signal ? -1 : null);
  }, () => {
    session.done = true;
    session.process = null;
    session.resolve?.();
  });

  child.on("error", (err) => {
    clearTimeout(timer);
    cancelKill?.();
    if (!session.done) {
      session.exitCode = -1;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES") session.spawnFailed = true;
      session.output += `\nProcess error: ${explainSpawnError(err as NodeJS.ErrnoException, opts.cwd)}`;
      session.done = true;
      session.process = null;
      session.resolve?.();
    }
  });

  return { session, done };
}

/**
 * Spawn a binary directly (no shell). Use for invoking known tools like `rg`
 * with structured args — avoids shell-quoting bugs and works on platforms
 * without /bin/bash.
 */
export function executeArgv(opts: {
  file: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeout?: number;
  maxOutputBytes?: number;
  onOutput?: (chunk: string) => void;
  /** Own process group on Unix so killSession can reach the whole tree. */
  detached?: boolean;
}): { session: ExecutorSession; done: Promise<void> } {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  const maxOutput = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

  const session: ExecutorSession = {
    id: "",
    command: `${opts.file} ${opts.args.join(" ")}`,
    output: "",
    exitCode: null,
    done: false,
    truncated: false,
    spawnFailed: false,
    process: null,
  };

  const done = new Promise<void>((resolve) => {
    session.resolve = resolve;
  });

  const env: Record<string, string> = {};
  const source = opts.env ?? process.env;
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) env[k] = v;
  }

  let child: ChildProcess;
  try {
    child = spawn(opts.file, opts.args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: opts.cwd,
      env,
      detached: opts.detached ?? false,
    });
  } catch (err) {
    session.exitCode = -1;
    session.spawnFailed = true;
    const msg = err instanceof Error
      ? explainSpawnError(err as NodeJS.ErrnoException, opts.cwd)
      : String(err);
    session.output = `Failed to spawn ${opts.file}: ${msg}`;
    session.done = true;
    session.resolve?.();
    return { session, done };
  }

  session.process = child;

  const handleText = (raw: string) => {
    if (!raw) return;
    const clean = stripAnsi(raw);
    session.output += clean;
    if (session.output.length > maxOutput) {
      session.output = session.output.slice(-maxOutput);
      session.truncated = true;
    }
    opts.onOutput?.(raw);
  };

  const outDecoder = new StringDecoder("utf-8");
  const errDecoder = new StringDecoder("utf-8");
  child.stdout?.on("data", (d: Buffer) => handleText(outDecoder.write(d)));
  child.stderr?.on("data", (d: Buffer) => handleText(errDecoder.write(d)));
  child.stdout?.on("end", () => handleText(outDecoder.end()));
  child.stderr?.on("end", () => handleText(errDecoder.end()));

  const timer = setTimeout(() => {
    if (!session.done && session.process) {
      try { session.process.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        if (!session.done && session.process) {
          try { session.process.kill("SIGKILL"); } catch {}
        }
      }, 5000).unref();
    }
  }, timeout);

  onExitDrained(child, (code, signal) => {
    clearTimeout(timer);
    session.exitCode = code ?? (signal ? -1 : null);
  }, () => {
    session.done = true;
    session.process = null;
    session.resolve?.();
  });

  child.on("error", (err) => {
    clearTimeout(timer);
    if (!session.done) {
      session.exitCode = -1;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES") session.spawnFailed = true;
      session.output += `\nProcess error: ${explainSpawnError(err as NodeJS.ErrnoException, opts.cwd)}`;
      session.done = true;
      session.process = null;
      session.resolve?.();
    }
  });

  return { session, done };
}

/**
 * Kill a running session's process group: SIGTERM, then SIGKILL after 5s.
 * Returns a cleanup that cancels the pending SIGKILL — callers should invoke
 * it once the process has exited.
 */
export function killSession(session: ExecutorSession): () => void {
  const proc = session.process;
  if (!proc || !proc.pid) return () => {};

  // Try process-group kill first (works for executeCommand's detached bash
  // children on Unix); fall back to direct kill (executeArgv's non-detached
  // spawn, and Windows where negative pids aren't supported).
  if (process.platform !== "win32") {
    try { process.kill(-proc.pid, "SIGTERM"); } catch {}
  }
  try { proc.kill("SIGTERM"); } catch {}

  let settled = false;
  const fallback = setTimeout(() => {
    if (!settled && !session.done && proc.pid) {
      if (process.platform !== "win32") {
        try { process.kill(-proc.pid, "SIGKILL"); } catch {}
      }
      try { proc.kill("SIGKILL"); } catch {}
    }
  }, 5000);

  fallback.unref();

  return () => {
    if (!settled) {
      settled = true;
      clearTimeout(fallback);
    }
  };
}
