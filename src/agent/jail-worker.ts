/**
 * A jailed run's tools go through a worker that lives in the jail (see
 * jail-worker-main.ts): one per project and options, started on the first
 * call, kept for the session so /tmp and the jail's home last between calls.
 * It is started again when the project's protected paths change, so the
 * jail holds the new ones read-only: between queries what changed is
 * yours; during a run whatever appeared at a protected path is moved away
 * first (nothing else writes the project then). It stops with agent-sh (its
 * stdin closes).
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverGlobalSkills, discoverProjectSkills } from "./skills.js";
import {
  jailCommand, jailProfile, projectProtection, restoredNote, restoreProtected,
  type JailProfile, type JailRun,
} from "./jail.js";
import type { ToolResult } from "./types.js";
import type { FileReadCache, FileReadState } from "./tools/read-file.js";

/** How long a new worker may take to answer (pasta, node, and tsx in development). */
const READY_TIMEOUT = 30_000;
/** Workers kept at once (another project or other options start their own). */
const MAX_WORKERS = 2;

export interface JailedBash {
  output: string;
  truncated: boolean;
  exitCode: number | null;
  spawnFailed: boolean;
}

interface Pending {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  onChunk?: (chunk: string) => void;
}

/** npm packages the worker's code imports (see jail-worker-main.ts and the tools). */
const WORKER_PACKAGES = ["diff", "string-width", "strip-ansi", "@vscode/ripgrep"];

/**
 * How node runs one of agent-sh's programs in a jail (`jail-worker-main`,
 * `jail-relay`), and the read-only folders that takes: node's own, agent-sh's
 * (package.json) and the node_modules its packages resolve to (a package
 * manager may have put them above agent-sh's folder).
 */
export function jailedNodeProgram(name: "jail-worker-main" | "jail-relay"): { folders: string[]; argv: string[] } {
  const here = fileURLToPath(import.meta.url);
  const ext = path.extname(here);
  const main = path.join(path.dirname(here), `${name}${ext}`);
  const folders = new Set([path.resolve(path.dirname(here), "..", "..")]);
  const marker = `${path.sep}node_modules${path.sep}`;
  const specifiers = [...WORKER_PACKAGES, ...(ext === ".ts" ? ["tsx"] : [])];
  for (const spec of specifiers) {
    try {
      const file = fileURLToPath(import.meta.resolve(spec));
      const at = file.lastIndexOf(marker);
      if (at >= 0) folders.add(file.slice(0, at + marker.length - 1));
    } catch { /* not installed: the tool that needs it says so */ }
  }
  // From the sources (tests, `npm run dev`) node needs tsx to load TypeScript.
  const loader = ext === ".ts" ? ["--import", import.meta.resolve("tsx")] : [];
  return { folders: [nodePrefix(), ...folders], argv: [process.execPath, ...loader, main] };
}

/** Folders of the skills the prompt lists, so read_file can open them in the jail. */
function skillDirs(root: string): string[] {
  try {
    return [...new Set([...discoverGlobalSkills(), ...discoverProjectSkills(root)].map((s) => path.dirname(s.filePath)))];
  } catch {
    return [];
  }
}

/** node's own install folder (…/bin/node → …). */
function nodePrefix(): string {
  return path.dirname(path.dirname(fs.realpathSync(process.execPath)));
}

export class JailWorker {
  readonly profile: JailProfile;
  private child: ChildProcess;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private ready: Promise<void>;
  private stderr = "";
  private stopped = false;
  exited = false;

  constructor(readonly run: JailRun) {
    const { folders, argv } = jailedNodeProgram("jail-worker-main");
    this.profile = jailProfile(run.root, {
      ...run.options,
      support: [...folders, ...skillDirs(run.root)],
    });
    const cmd = jailCommand(this.profile, argv, { cwd: this.profile.root });
    this.child = spawn(cmd.file, cmd.args, { env: cmd.env, stdio: ["pipe", "pipe", "pipe"] });
    // agent-sh does not wait for an idle worker to exit (see hold).
    this.hold(false);

    let readyResolve!: () => void;
    let readyReject!: (err: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    this.ready.catch(() => {});
    const timer = setTimeout(() => readyReject(new Error(`the jail did not start within ${READY_TIMEOUT / 1000} s${this.stderrTail()}`)), READY_TIMEOUT);
    timer.unref();

    let buffer = "";
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (data: string) => {
      buffer += data;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.ready) {
          clearTimeout(timer);
          readyResolve();
          continue;
        }
        const p = this.pending.get(msg.id as number);
        if (!p) continue;
        if (typeof msg.chunk === "string") {
          p.onChunk?.(msg.chunk);
        } else {
          this.pending.delete(msg.id as number);
          if (typeof msg.error === "string") p.reject(new Error(msg.error));
          else p.resolve(msg);
        }
      }
    });
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (data: string) => { this.stderr = (this.stderr + data).slice(-4000); });
    const gone = (why: string) => {
      if (this.exited) return;
      this.exited = true;
      clearTimeout(timer);
      const err = new Error(`${this.stopped ? "the jail was stopped" : `the jail stopped (${why})`}${this.stderrTail()}`);
      readyReject(err);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    this.child.on("error", (err) => gone(err.message));
    this.child.on("exit", (code, signal) => gone(signal ? `signal ${signal}` : `exit ${code}`));
    this.child.stdin!.on("error", () => {});
  }

  /** Keep node running for the worker while calls wait on it, not when idle. */
  private hold(on: boolean): void {
    const method = on ? "ref" : "unref";
    this.child[method]();
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      (s as unknown as Record<string, (() => void) | undefined> | null)?.[method]?.call(s);
    }
  }

  private stderrTail(): string {
    const tail = this.stderr.trim().split("\n").slice(-5).join("\n");
    return tail ? `: ${tail}` : "";
  }

  private waiting = 0;

  private async request(msg: Record<string, unknown>, onChunk?: (chunk: string) => void, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.waiting++ === 0 && !this.exited) this.hold(true);
    try {
      await this.ready;
      if (this.exited) throw new Error("the jail stopped");
      signal?.throwIfAborted();
      const id = this.nextId++;
      const done = new Promise<Record<string, unknown>>((resolve, reject) => this.pending.set(id, { resolve, reject, onChunk }));
      const cancel = () => this.write({ id, op: "cancel" });
      signal?.addEventListener("abort", cancel, { once: true });
      this.write({ ...msg, id });
      try {
        return await done;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    } finally {
      if (--this.waiting === 0 && !this.exited) this.hold(false);
    }
  }

  private write(msg: Record<string, unknown>): void {
    if (!this.exited) this.child.stdin!.write(JSON.stringify(msg) + "\n");
  }

  /** Run one of ash's file tools in the jail. */
  async tool(name: string, args: Record<string, unknown>, cwd: string, opts: {
    onChunk?: (chunk: string) => void;
    signal?: AbortSignal;
    cache?: Array<[string, FileReadState]>;
  } = {}): Promise<{ result: ToolResult; cache: Array<[string, FileReadState]> }> {
    const msg = await this.request({ op: "tool", tool: name, args, cwd, cache: opts.cache ?? [] }, opts.onChunk, opts.signal);
    return { result: msg.result as ToolResult, cache: (msg.cache as Array<[string, FileReadState]> | undefined) ?? [] };
  }

  /** Run a shell command in the jail. */
  async bash(command: string, cwd: string, timeout: number, onChunk?: (chunk: string) => void, signal?: AbortSignal): Promise<JailedBash> {
    const msg = await this.request({ op: "bash", command, cwd, timeout }, onChunk, signal);
    return msg.result as JailedBash;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    try { this.child.stdin!.end(); } catch { /* gone */ }
    const child = this.child;
    setTimeout(() => { if (!this.exited) child.kill("SIGKILL"); }, 2000).unref();
  }
}

const workers = new Map<string, JailWorker>();

const sameProtection = (a: JailProfile["protect"], b: JailProfile["protect"]) =>
  JSON.stringify(a) === JSON.stringify(b);

const keyOf = (run: JailRun) => JSON.stringify([run.root, run.options ?? {}]);

/**
 * A query starts: a worker whose project gained or lost protected paths
 * since (you changed them between queries) is stopped, the next call
 * starts one that knows them.
 */
export function jailRunStarts(run: JailRun): void {
  const key = keyOf(run);
  const worker = workers.get(key);
  if (worker && (worker.exited || !sameProtection(worker.profile.protect, projectProtection(worker.profile.root)))) {
    worker.stop();
    workers.delete(key);
  }
}

/**
 * The worker for this jailed run: the one already running, or a new one.
 * `restored`: protected paths that appeared during the run, moved away
 * before the jail was built again around the project as it is now.
 */
export function jailWorker(run: JailRun): { worker: JailWorker; restored: string[] } {
  const key = keyOf(run);
  let worker = workers.get(key);
  let restored: string[] = [];
  if (worker && !worker.exited && !sameProtection(worker.profile.protect, projectProtection(worker.profile.root))) {
    restored = restoreProtected(worker.profile);
  }
  if (worker && (worker.exited || !sameProtection(worker.profile.protect, projectProtection(worker.profile.root)))) {
    worker.stop();
    workers.delete(key);
    worker = undefined;
  }
  if (!worker) worker = new JailWorker(run);
  workers.delete(key);
  workers.set(key, worker);
  for (const [k, w] of workers) {
    if (workers.size <= MAX_WORKERS) break;
    w.stop();
    workers.delete(k);
  }
  return { worker, restored };
}

/** The note for protected paths moved away before and after a call. */
function movedNote(before: string[], worker: JailWorker): string {
  return restoredNote([...before, ...restoreProtected(worker.profile)]);
}

/**
 * Run a shell command in the jail of `run`. `note`: protected paths that
 * were moved away (see restoredNote), empty when none.
 */
export async function runBashInJail(run: JailRun, command: string, cwd: string, timeout: number, opts: {
  onChunk?: (chunk: string) => void;
  signal?: AbortSignal;
} = {}): Promise<JailedBash & { note: string }> {
  const { worker, restored } = jailWorker(run);
  try {
    const result = await worker.bash(command, cwd, timeout, opts.onChunk, opts.signal);
    return { ...result, note: movedNote(restored, worker) };
  } catch (err) {
    return {
      output: `Jail: ${err instanceof Error ? err.message : String(err)}`,
      truncated: false, exitCode: 1, spawnFailed: true,
      note: movedNote(restored, worker),
    };
  }
}

/** Stop every jail worker (agent-sh is stopping, or tests are done). */
export function stopJailWorkers(): void {
  for (const w of workers.values()) w.stop();
  workers.clear();
}

/**
 * Run file tool `name` in the jail of `run` and return its result; a
 * protected path a write put in place is moved away again. read_file's
 * last-read note for the file travels with the call and comes back.
 */
export async function runToolInJail(run: JailRun, name: string, args: Record<string, unknown>, cwd: string, opts: {
  onChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  cache?: FileReadCache;
  cacheKey?: string;
  modifies?: boolean;
} = {}): Promise<ToolResult> {
  try {
    const { worker, restored } = jailWorker(run);
    const entry = opts.cache && opts.cacheKey ? opts.cache.get(opts.cacheKey) : undefined;
    const { result, cache } = await worker.tool(name, args, cwd, {
      onChunk: opts.onChunk,
      signal: opts.signal,
      cache: entry && opts.cacheKey ? [[opts.cacheKey, entry]] : [],
    });
    if (opts.cache && opts.cacheKey) {
      opts.cache.delete(opts.cacheKey);
      for (const [k, v] of cache) opts.cache.set(k, v);
    }
    const note = opts.modifies || restored.length ? movedNote(restored, worker) : "";
    if (note && typeof result.content === "string") result.content = `${result.content}\n${note}`;
    return result;
  } catch (err) {
    return { content: `Jail: ${err instanceof Error ? err.message : String(err)}`, exitCode: 1, isError: true };
  }
}
