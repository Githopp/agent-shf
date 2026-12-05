/**
 * The jail worker: started by jail-worker.ts inside a jail (one per project
 * and options), it runs ash's file tools and shell commands there, so what
 * they read and write is what the jail shows: the project, the system
 * read-only, an empty home, a private /tmp that lasts the session.
 *
 * Protocol: one JSON object per line. In on stdin:
 *   { id, op: "tool", tool, args, cwd, cache? }   a file tool
 *   { id, op: "bash", command, cwd, timeout }     a shell command
 *   { id, op: "cancel" }                          stop request `id`
 * Out on stdout: { ready: true } once, then { id, chunk } while a request
 * streams and { id, result } or { id, error } when it ends. The worker exits
 * when stdin closes (agent-sh stopped it or went away).
 *
 * When the last running command ends, every process it left behind in the
 * jail is killed before the result goes out, as if each command had its own
 * jail: nothing keeps running between calls to change the project after
 * agent-sh checked it.
 */
import * as fs from "node:fs";
import * as readline from "node:readline";
import { executeCommand, killSession, type ExecutorSession } from "../utils/executor.js";
import type { ToolDefinition } from "./types.js";
import { createReadFileTool, type FileReadCache, type FileReadState } from "./tools/read-file.js";
import { createWriteFileTool } from "./tools/write-file.js";
import { createEditFileTool } from "./tools/edit-file.js";
import { createGrepTool } from "./tools/grep.js";
import { createGlobTool } from "./tools/glob.js";
import { createLsTool } from "./tools/ls.js";

type Request =
  | { id: number; op: "tool"; tool: string; args: Record<string, unknown>; cwd: string; cache?: Array<[string, FileReadState]> }
  | { id: number; op: "bash"; command: string; cwd: string; timeout: number }
  | { id: number; op: "cancel" };

const TOOLS: Record<string, (cwd: string, cache: FileReadCache) => ToolDefinition> = {
  read_file: (cwd, cache) => createReadFileTool(() => cwd, cache),
  write_file: (cwd) => createWriteFileTool(() => cwd),
  edit_file: (cwd) => createEditFileTool(() => cwd),
  grep: (cwd) => createGrepTool(() => cwd),
  glob: (cwd) => createGlobTool(() => cwd),
  ls: (cwd) => createLsTool(() => cwd),
};

// stdout carries the protocol only.
const toStderr = (...args: unknown[]) => process.stderr.write(args.map(String).join(" ") + "\n");
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

const running = new Map<number, { abort: AbortController; session?: ExecutorSession }>();
let commands = 0;

/** A process's group, from /proc (null: gone). */
function groupOf(pid: string): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
  } catch {
    return null;
  }
}

/** Kill what commands left running: all but the jail's init, the worker and
 *  its own group (rg for a file tool). The jail has its own pid namespace. */
function sweep(): void {
  const own = groupOf("self");
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return;
  }
  for (const pid of pids) {
    if (pid === "1" || Number(pid) === process.pid) continue;
    const group = groupOf(pid);
    if (group === null || group === own) continue;
    try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ }
  }
}

async function handle(req: Request): Promise<void> {
  if (req.op === "cancel") {
    const run = running.get(req.id);
    run?.abort.abort();
    if (run?.session) killSession(run.session);
    return;
  }
  const run: { abort: AbortController; session?: ExecutorSession } = { abort: new AbortController() };
  running.set(req.id, run);
  try {
    if (req.op === "tool") {
      const make = TOOLS[req.tool];
      if (!make) throw new Error(`the jail has no tool ${req.tool}`);
      const cache: FileReadCache = new Map(req.cache ?? []);
      const result = await make(req.cwd, cache).execute(
        req.args,
        (chunk) => send({ id: req.id, chunk }),
        { signal: run.abort.signal },
      );
      send({ id: req.id, result, cache: [...cache.entries()] });
    } else {
      commands++;
      const { session, done } = executeCommand({
        command: req.command,
        cwd: req.cwd,
        env: process.env as Record<string, string>,
        timeout: req.timeout,
        onOutput: (chunk) => send({ id: req.id, chunk }),
      });
      run.session = session;
      if (run.abort.signal.aborted) killSession(session);
      try {
        await done;
      } finally {
        commands--;
      }
      if (commands === 0) sweep();
      send({
        id: req.id,
        result: { output: session.output, truncated: session.truncated, exitCode: session.exitCode, spawnFailed: session.spawnFailed },
      });
    }
  } catch (err) {
    send({ id: req.id, error: err instanceof Error ? err.message : String(err) });
  } finally {
    running.delete(req.id);
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let req: Request;
  try {
    req = JSON.parse(line) as Request;
  } catch {
    return;
  }
  void handle(req);
});
lines.on("close", () => {
  for (const run of running.values()) {
    run.abort.abort();
    if (run.session) killSession(run.session);
  }
  process.exit(0);
});
send({ ready: true });
