/**
 * Pi bridge — runs the installed `pi` program as agent-sh's backend: a
 * process of its own, in RPC mode (`pi --mode rpc`), spoken to in JSON lines
 * over its stdin and stdout. Pure protocol translator between pi's events and
 * agent-sh's bus.
 *
 * pi runs in the folder agent-sh gives it (`call("cwd")`). Another folder is
 * another conversation, so a query asked from one starts a new pi there; a
 * change of jail restarts pi in the same folder, its session file carried
 * over. Another backend taking over stops pi but not its conversation: back
 * in the same folder, pi opens the session file it left behind.
 *
 * rpc-extension.js gives pi what agent-sh's modes ask for, from a run file
 * agent-sh writes before every prompt:
 *  - the mode's system prompt for that run (a section of pi's own prompt, or
 *    replacing it) and the jail's notes
 *  - suggest_command, which stages a command at your shell prompt
 *
 * pi's RPC protocol, as agent-sh's bus sees it:
 *  - prompt() during a run rejects: mid-run submits queue as followUps
 *    (`streamingBehavior`), as pi takes them
 *  - agent_end fires per agent run; agent_settled fires once the queue and
 *    retries drain — response text ends at agent_end, the spinner ends at
 *    agent_settled
 *
 * Jail (`j`): pi runs whole in agent-sh's jail around the project, files
 * changing only there (web on or off); its ~/.pi/agent is shared, settings,
 * trust and extensions read-only.
 *
 * Settings (~/.agent-sh/settings.json, all optional):
 *   "pi": {
 *     "executable": "/run/current-system/sw/bin/pi" // default: `pi` on PATH
 *   }
 *
 * Usage:
 *   agent-sh -e examples/extensions/pi-bridge
 */
import type { ExtensionContext } from "agent-sh/types";
import type { DiffResult } from "agent-sh/utils/diff";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What is new in a tool's output `next` (all of it so far) after `seen`
 * (shown before). When the output was cut to its tail, the new window
 * starts inside `seen`: only the part past it is new.
 */
export function newOutput(seen: string, next: string): string {
  if (next.startsWith(seen)) return next.slice(seen.length);
  // Where in `seen` the window starts: at its first line, the longest
  // overlap that fits (a few hundred tries at most).
  const nl = next.indexOf("\n");
  const probe = next.slice(0, Math.min(nl < 0 ? next.length : nl + 1, 120));
  let tries = 0;
  for (let at = probe ? seen.indexOf(probe, 1) : -1; at > 0 && tries < 300; at = seen.indexOf(probe, at + 1), tries++) {
    const rest = seen.slice(at);
    if (next.startsWith(rest)) return next.slice(rest.length);
  }
  return next;
}

/** The jail a query asks for: its options, and whether the project is
 *  read-only in it (r). */
export interface JailWant {
  jail: object | true;
  readOnly: boolean;
}

/** From a submit's `jail` and `readOnly`: null runs unjailed. Read-only
 *  always runs in a jail (with the mode's jail options, if it sent them). */
export function jailWant(jail: unknown, readOnly: unknown): JailWant | null {
  const options = typeof jail === "object" && jail !== null ? jail : jail === true ? true : null;
  if (readOnly === true) return { jail: options ?? true, readOnly: true };
  return options ? { jail: options, readOnly: false } : null;
}

/** A pi event as it comes over RPC: pi's own shape, passed on unchanged. */
type PiEvent = { type: string; [key: string]: any };

/** What the host's `sandbox:jail-spawn` gives back (see agent-sh's jail-harness.ts). */
interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  check(): { note: string };
  done(): { note: string };
}

/** Settings under the "pi" key. */
interface BridgeSettings extends Record<string, unknown> {
  executable?: string;
}

/**
 * The installed `pi` program: the setting, else `pi` on PATH as a full path
 * (a bare name may not be on the jail's PATH). Null when there is none.
 */
export function piProgram(configured: unknown): string | null {
  if (typeof configured === "string" && configured) return configured;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "pi");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

/**
 * The folders holding pi's sessions, made for this agent-sh process and
 * removed when it exits. They outlive each pi process on purpose: a switch to
 * another backend must not throw pi's conversation away, and only agent-sh
 * knows when that is over.
 */
const sessionDirs: string[] = [];
let removingOnExit = false;
/** Have `dir` removed when agent-sh exits. The exit handler is added once, for
 *  all of them: one per folder would pile up over a long session. */
function removeOnExit(dir: string): void {
  sessionDirs.push(dir);
  if (removingOnExit) return;
  removingOnExit = true;
  process.once("exit", () => {
    for (const each of sessionDirs) {
      try {
        rmSync(each, { recursive: true, force: true });
      } catch { /* already gone, or not ours to remove */ }
    }
  });
}

/**
 * pi as a process of its own, spoken to in RPC (JSON lines over stdio):
 * commands get their response by id, session events and extension UI
 * requests are handed on.
 */
export class PiRpc {
  private nextId = 1;
  private waiting = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
  private buffer = "";
  private closedWith: Error | null = null;

  constructor(
    readonly proc: ChildProcess,
    private readonly onEvent: (record: any) => void,
    private readonly onUi: (record: any) => void,
  ) {
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => this.feed(chunk));
    proc.stdin!.on("error", () => { /* reported by its exit */ });
  }

  /** Records end at LF only (U+2028 may sit inside a JSON string). */
  private feed(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let record: any;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record?.type === "response" && typeof record.id === "string" && this.waiting.has(record.id)) {
        const waiter = this.waiting.get(record.id)!;
        this.waiting.delete(record.id);
        if (record.success === false) waiter.reject(new Error(String(record.error ?? `${record.command} failed`)));
        else waiter.resolve(record.data);
      } else if (record?.type === "extension_ui_request") {
        this.onUi(record);
      } else if (record?.type !== "response") {
        this.onEvent(record);
      }
    }
  }

  send(record: Record<string, unknown>): void {
    if (this.closedWith) return;
    try {
      this.proc.stdin!.write(JSON.stringify(record) + "\n");
    } catch { /* reported by its exit */ }
  }

  request<T = any>(command: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = `agent-sh-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
          this.waiting.delete(id);
          reject(new Error(`pi: no answer to ${String(command.type)} within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs)
        : undefined;
      this.waiting.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ ...command, id });
    });
  }

  /** It is gone: every open request fails with `error`. */
  fail(error: Error): void {
    this.closedWith = error;
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
  }

  /** An orderly stop (stdin closed), forced after a few seconds. */
  stop(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const force = setTimeout(() => this.proc.kill("SIGKILL"), 3000);
      this.proc.once("close", () => { clearTimeout(force); resolve(); });
      try { this.proc.stdin!.end(); } catch { /* gone already */ }
      this.proc.kill("SIGTERM");
    });
  }
}

const TOOL_KINDS: Record<string, string> = {
  bash: "execute",
  read: "read",
  ls: "read",
  find: "read",
  grep: "search",
  edit: "execute",
  write: "execute",
};
const kindForTool = (name: string): string => TOOL_KINDS[name] ?? "execute";

/** The host's handler call, as an extension context gives it. */
export type HostCall = (name: string, ...args: any[]) => any;

/** A write's diff, as agent-sh shows it; null when nothing changed. A new
 *  file diffs against nothing, so every line reads as added. The diff comes
 *  from the host: this bridge has no copy of agent-sh to compute one, and an
 *  older host without `diff:compute` leaves it null (a write shows without
 *  its diff body, as other tools without diffs do). */
export function buildDiffFromTexts(
  call: HostCall,
  oldText: string,
  newText: string,
  isNewFile: boolean,
): DiffResult | null {
  if (oldText === newText) return null;
  let diff: DiffResult | null;
  try {
    diff = call("diff:compute", isNewFile ? null : oldText, newText) as DiffResult | null;
  } catch {
    return null;
  }
  if (!diff || diff.isIdentical) return null;
  return diff;
}

// Pi's edit returns a custom diff string: prefix(+/-/space) + lineNum + " " + text, "..." between hunks.
function parsePiDiff(raw: unknown): DiffResult | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const hunks: DiffResult["hunks"] = [];
  let current: DiffResult["hunks"][number]["lines"] = [];
  let added = 0;
  let removed = 0;
  let hasOriginal = false;
  let delta = 0;

  const flush = () => {
    if (current.length > 0) hunks.push({ lines: current });
    current = [];
  };

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    const prefix = line[0];
    const rest = line.slice(1);
    if (prefix === " " && rest.trim() === "...") { flush(); continue; }
    const m = rest.match(/^\s*(\d+)\s(.*)$/);
    if (!m) continue;
    const num = parseInt(m[1]!, 10);
    const text = m[2]!;
    if (prefix === "+") {
      current.push({ type: "added", oldNo: null, newNo: num, text });
      added++;
      delta++;
    } else if (prefix === "-") {
      current.push({ type: "removed", oldNo: num, newNo: null, text });
      removed++;
      delta--;
      hasOriginal = true;
    } else if (prefix === " ") {
      current.push({ type: "context", oldNo: num, newNo: num + delta, text });
      hasOriginal = true;
    }
  }
  flush();

  if (hunks.length === 0) return null;
  return { hunks, added, removed, isIdentical: added + removed === 0, isNewFile: !hasOriginal };
}

export default function activate(ctx: ExtensionContext): void {
  const { bus, call } = ctx;
  const settings = ctx.getExtensionSettings<BridgeSettings>("pi", {});

  /** The folder agent-sh gives pi (its shell's cwd), read at each submit. */
  const cwd = (): string => {
    const v = call("cwd");
    return typeof v === "string" && v ? v : process.cwd();
  };

  // ThinkingLevel's TS schema is minimal|low|medium|high|xhigh|max, but pi
  // accepts "off" (no thinking) at runtime — its own sessions use that value.
  const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

  /** The agent mode's system prompt for the query being sent (agent:submit's
   *  systemPrompt); rpc-extension.js applies it to that run. */
  let runPrompt: { text: string; mode: "append" | "replace" } | undefined;

  // Pi's tool_execution_end omits `args` — cache from start so the end handler can use the path.
  const pendingArgs = new Map<string, any>();
  /** The output each running tool has shown so far. */
  const shownOutput = new Map<string, string>();
  // Snapshot disk content before pi writes; diffed against args.content at end.
  const pendingWriteSnapshot = new Map<string, { oldContent: string; isNewFile: boolean }>();

  // agent-sh asks for the model list through a synchronous pipe
  // (config:get-models: /model, its completion), but pi answers
  // asynchronously: keep a copy, filled at start and on every ask.
  let modelCache: Array<{ id: string; provider: string }> = [];
  /** The model the running pi says it is on. */
  let rpcModel: { id: string; provider: string } | null = null;
  let rpcThinking = "off";
  /** pi's prompts to go back to (agent:get-prompts asks synchronously). */
  let forkCache: Array<{ entryId: string; text: string }> = [];

  let fullResponseText = "";
  // Between agent_start and agent_settled pi has a run open: mid-run submits
  // queue as followUps instead.
  let busy = false;

  /** Private folder: pi's sessions and the run file, bound into the jail. */
  let piDir: string | null = null;
  const sessionDir = (): string => {
    if (!piDir) {
      piDir = mkdtempSync(join(tmpdir(), "agent-sh-pi-"));
      // Kept until agent-sh exits: pi stopping (another backend, another
      // jail) must find its session files still there when it comes back.
      removeOnExit(piDir);
    }
    return piDir;
  };
  const runFile = (): string => join(sessionDir(), "run.json");

  const RPC_EXTENSION = fileURLToPath(new URL("./rpc-extension.js", import.meta.url));

  /** `pi --version`, once: what agent:info shows ("unknown" if it cannot say). */
  let version: string | null = null;
  const piVersion = (program: string): string => {
    version ??= (() => {
      try {
        const said = execFileSync(program, ["--version"], { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        return said || "unknown";
      } catch {
        return "unknown";
      }
    })();
    return version;
  };

  /** The pi process running now: its program, folder, the key it answers to,
   *  and its jail. */
  interface Running {
    rpc: PiRpc;
    program: string;
    dir: string;
    key: string;
    jail: JailSpawn | null;
  }
  let running: Running | null = null;
  /** The session file the running pi writes its conversation to, with the
   *  folder it runs in. Kept when pi stops, so a pi started again in that same
   *  folder goes on with the conversation instead of starting a new one. */
  let session: { dir: string; file: string } | null = null;
  /** A start on its way: a submit arriving meanwhile waits for it. */
  let starting: Promise<void> | null = null;

  /** What a process answers to: the folder pi runs in and the jail it was
   *  started in ("plain": none). A change of either restarts it. */
  const runKey = (dir: string, want: JailWant | null): string => JSON.stringify([dir, want ?? "plain"]);

  /** The folder of the running pi, for its tools' relative paths. */
  const runningDir = (): string => running?.dir ?? cwd();

  /** Whether the host can build a jail here (older hosts cannot). */
  const jailAvailable = (): boolean => {
    try {
      return (call("sandbox:jail-status") as { available?: boolean } | null)?.available === true;
    } catch {
      return false;
    }
  };

  const handleEvent = (event: PiEvent): void => {
    switch (event.type) {
      case "agent_start":
        busy = true;
        fullResponseText = "";
        break;

      case "message_update": {
        const ame = event.assistantMessageEvent;
        if (ame?.type === "text_delta") {
          bus.emitTransform("agent:response-chunk", {
            blocks: [{ type: "text" as const, text: ame.delta }],
          });
          fullResponseText += ame.delta;
        } else if (ame?.type === "thinking_delta") {
          bus.emit("agent:thinking-chunk", { text: ame.delta });
        }
        break;
      }

      case "message_end": {
        // Synthesize agent:tool-batch so tui-renderer groups parallel tool calls under one header.
        const msg = event.message;
        if (msg?.role === "assistant" && Array.isArray(msg.content)) {
          const groupMap = new Map<string, Array<{ name: string }>>();
          for (const block of msg.content) {
            if (block?.type === "toolCall" && typeof block.name === "string") {
              const kind = kindForTool(block.name);
              if (!groupMap.has(kind)) groupMap.set(kind, []);
              groupMap.get(kind)!.push({ name: block.name });
            }
          }
          if (groupMap.size > 0) {
            const groups = Array.from(groupMap.entries()).map(([kind, tools]) => ({ kind, tools }));
            bus.emit("agent:tool-batch", { groups });
          }
        }
        break;
      }

      case "tool_execution_start": {
        const ev = event;
        if (ev.toolCallId) pendingArgs.set(ev.toolCallId, ev.args);
        if (ev.toolName === "write" && ev.toolCallId && typeof ev.args?.path === "string") {
          // Relative paths are the running pi's, in the folder agent-sh gave it.
          const abs = resolvePath(runningDir(), ev.args.path);
          let oldContent = "";
          let isNewFile = true;
          if (existsSync(abs)) {
            try { oldContent = readFileSync(abs, "utf8"); isNewFile = false; } catch {}
          }
          pendingWriteSnapshot.set(ev.toolCallId, { oldContent, isNewFile });
        }
        bus.emit("agent:tool-started", {
          title: ev.toolName,
          name: ev.toolName,
          toolCallId: ev.toolCallId,
          kind: kindForTool(ev.toolName),
          rawInput: ev.args,
        });
        break;
      }

      case "tool_execution_update": {
        // pi's bash sends all its output so far each time: only what is new
        // is shown.
        const ev = event;
        const pr = ev.partialResult as
          | { content?: Array<{ type: string; text?: string }> }
          | undefined;
        const text = (pr?.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => c.text).join("");
        const chunk = newOutput(shownOutput.get(ev.toolCallId) ?? "", text);
        if (ev.toolCallId) shownOutput.set(ev.toolCallId, text);
        if (chunk) bus.emit("agent:tool-output-chunk", { chunk });
        break;
      }

      case "tool_execution_end": {
        const ev = event;
        const args = ev.toolCallId ? pendingArgs.get(ev.toolCallId) : undefined;
        if (ev.toolCallId) pendingArgs.delete(ev.toolCallId);
        shownOutput.delete(ev.toolCallId);
        let resultDisplay: { body?: { kind: "diff"; diff: unknown; filePath: string } } | undefined;
        if (ev.toolName === "edit" && typeof args?.path === "string") {
          const rawDiff = ev.result?.details?.diff;
          const parsed = parsePiDiff(rawDiff);
          if (parsed) {
            resultDisplay = {
              body: { kind: "diff", diff: parsed, filePath: args.path },
            };
          }
        } else if (ev.toolName === "write" && typeof args?.path === "string" && !ev.isError) {
          const snap = ev.toolCallId ? pendingWriteSnapshot.get(ev.toolCallId) : undefined;
          if (ev.toolCallId) pendingWriteSnapshot.delete(ev.toolCallId);
          if (snap) {
            const newContent = typeof args.content === "string" ? args.content : "";
            const built = buildDiffFromTexts(call, snap.oldContent, newContent, snap.isNewFile);
            if (built) {
              resultDisplay = {
                body: { kind: "diff", diff: built, filePath: args.path },
              };
            }
          }
        }
        bus.emit("agent:tool-completed", {
          toolCallId: ev.toolCallId,
          exitCode: ev.isError ? 1 : 0,
          kind: kindForTool(ev.toolName),
          rawOutput: ev.result,
          resultDisplay,
        });
        break;
      }

      case "agent_end":
        // The low-level run finished (its text is complete); queued or
        // self-recovering work may still follow — processing-done waits.
        bus.emitTransform("agent:response-done", {
          response: fullResponseText,
        });
        break;

      case "agent_settled":
        // Nothing will continue automatically: this submit (and anything
        // queued behind it) is done.
        busy = false;
        bus.emit("agent:processing-done", {});
        break;
    }
  };

  /** What pi's models are, as of the last ask. */
  const refreshRpcModels = async (): Promise<void> => {
    if (!running) return;
    try {
      const data = await running.rpc.request<{ models?: any[] }>({ type: "get_available_models" });
      modelCache = (data?.models ?? []).map((m) => ({ id: m.id, provider: m.provider }));
    } catch { /* keep the last list */ }
  };

  /** The prompts pi can go back to, as of the last turn. */
  const refreshForks = async (): Promise<void> => {
    if (!running) return;
    try {
      const data = await running.rpc.request<{ messages?: Array<{ entryId: string; text: string }> }>({ type: "get_fork_messages" });
      forkCache = Array.isArray(data?.messages) ? data.messages : [];
    } catch { /* keep the last list */ }
  };

  /** Ask the running pi where its conversation is now, and keep that with the
   *  folder it runs in. pi answers with a session file of its own after a
   *  reset or a fork, so the kept one is asked again rather than assumed. */
  const keepSessionFile = async (): Promise<void> => {
    const pi = running;
    if (!pi) return;
    try {
      const state = await pi.rpc.request<any>({ type: "get_state" }, 10_000);
      // Restarted meanwhile: that start already kept where it writes.
      if (running?.rpc !== pi.rpc) return;
      const file = state?.sessionFile;
      if (typeof file === "string" && file) session = { dir: pi.dir, file };
    } catch { /* keep the last one: an older pi may not say */ }
  };

  /** An event from pi: suggest_command is staged here (its own extension
   *  cannot reach agent-sh), what its jail says is noted as the turn ends,
   *  the rest goes on as it came. */
  const onRpcEvent = (event: any): void => {
    if (event?.type === "tool_execution_start" && event.toolName === "suggest_command") {
      bus.emit("shell:queue-command", { command: String(event.args?.command ?? "").trim().replace(/\n/g, " ") });
    }
    if (event?.type === "agent_settled") {
      // Before the turn ends, so the note comes above the prompt.
      const note = running?.jail?.check().note;
      if (note) bus.emit("ui:info", { message: note });
      void refreshForks();
      // The turn may have moved pi on (a reset or a fork inside it): keep the
      // session file it writes now, for a pi started again here later.
      void keepSessionFile();
    }
    handleEvent(event as PiEvent);
  };

  /** Extension dialogs have no one to answer them here: cancelled. Notices are shown. */
  const onRpcUi = (request: any): void => {
    if (["select", "confirm", "input", "editor"].includes(request?.method)) {
      running?.rpc.send({ type: "extension_ui_response", id: request.id, cancelled: true });
    } else if (request?.method === "notify" && typeof request.message === "string") {
      bus.emit(request.notifyType === "error" ? "ui:error" : "ui:info", { message: `pi: ${request.message}` });
    }
  };

  /** What pi reads before every prompt: the mode's system prompt for that run
   *  and the jail's notes (empty without a jail). */
  const writeRunFile = (dir: string, want: JailWant | null): void => {
    let jailText = "";
    if (want) {
      try {
        const info = call("sandbox:jail-instructions", {
          cwd: dir, jail: want.jail, readOnlyProject: want.readOnly, harness: "pi", shell: "bash", suggest: "suggest_command",
        }) as { text?: unknown } | null;
        if (typeof info?.text === "string") jailText = info.text;
      } catch { /* an older host: no notes */ }
    }
    writeFileSync(runFile(), JSON.stringify({ mode: runPrompt ?? null, jail: jailText }));
  };

  /** pi as a process of its own in `dir` (as `want` says; null: no jail),
   *  going on from `carried` (a session file) when given. */
  const startRpc = async (dir: string, want: JailWant | null, carried: string | null): Promise<void> => {
    const program = piProgram(settings.executable);
    if (!program) throw new Error("no `pi` program found on PATH (set pi.executable in settings)");
    const sessions = sessionDir();
    const argv = [
      program, "--mode", "rpc", "--session-dir", sessions,
      ...(carried ? ["--session", carried] : []),
      "-e", RPC_EXTENSION,
    ];
    const extraEnv = { AGENT_SH_PI_RUN: runFile() };
    // Unjailed: the program itself. Jailed: what the host's sandbox makes of it.
    let file = program;
    let args = argv.slice(1);
    let spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
    let jail: JailSpawn | null = null;
    if (want) {
      const made = call("sandbox:jail-spawn", {
        argv, cwd: dir, env: process.env, extraEnv, harness: "pi",
        jail: want.jail, readOnlyProject: want.readOnly, own: [sessions], support: [dirname(RPC_EXTENSION)],
      }) as JailSpawn | { error: string } | null | undefined;
      if (!made || "error" in made) throw new Error(`no jail: ${made && "error" in made ? made.error : "this agent-sh cannot build one"}`);
      jail = made;
      file = made.file;
      args = made.args;
      spawnEnv = made.env;
    }
    const proc = spawn(file, args, { cwd: dir, env: spawnEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1500); });
    const client = new PiRpc(proc, onRpcEvent, onRpcUi);
    // agent-sh leaving takes it along.
    const stopWithUs = () => { if (proc.exitCode === null) proc.kill(); };
    process.once("exit", stopWithUs);
    proc.once("error", (err) => client.fail(new Error(`pi: cannot start ${program}: ${err.message}`)));
    proc.once("close", (code, signal) => {
      process.off("exit", stopWithUs);
      const tail = stderr.trim().split("\n").slice(-6).join("\n");
      client.fail(new Error(`pi stopped (${signal ?? `exit code ${code}`})${tail ? `:\n${tail}` : ""}`));
      const note = jail?.done().note;
      if (note) bus.emit("ui:info", { message: note });
      if (running?.rpc !== client) return;
      running = null;
      if (busy) {
        busy = false;
        bus.emit("agent:error", { message: `pi stopped (${signal ?? `exit code ${code}`})${tail ? `:\n${tail}` : ""}` });
        bus.emit("agent:processing-done", {});
      }
    });
    running = { rpc: client, program, dir, key: runKey(dir, want), jail };
    const state = await client.request<any>({ type: "get_state" }, 30_000);
    rpcModel = state?.model ? { id: state.model.id, provider: state.model.provider } : null;
    rpcThinking = typeof state?.thinkingLevel === "string" ? state.thinkingLevel : "off";
    // Where this pi writes its conversation: a pi started here later goes on
    // from that file rather than a new conversation.
    const sessionFile = state?.sessionFile;
    if (typeof sessionFile === "string" && sessionFile) session = { dir, file: sessionFile };
    await Promise.all([refreshRpcModels(), refreshForks()]);
    bus.emit("agent:info", { name: "pi", version: piVersion(program), model: rpcModel ? `${rpcModel.provider}/${rpcModel.id}` : undefined });
  };

  /** The conversation so far, as a session file the next pi can open (null:
   *  nothing said yet, or pi could not say where its session is). */
  const carryOut = async (): Promise<string | null> => {
    await keepSessionFile();
    const pi = running;
    const kept = session;
    if (!pi || !kept || kept.dir !== pi.dir || !existsSync(kept.file)) return null;
    return kept.file;
  };

  /** pi restarted in `dir` (as `want` says; null: no jail), going on from
   *  `carried` (a session file) when given. */
  const switchTo = async (dir: string, want: JailWant | null, carried: string | null): Promise<void> => {
    const old = running;
    running = null;
    if (old) await old.rpc.stop();
    forkCache = [];
    await startRpc(dir, want, carried);
  };

  type ListenerEntry =
    | { kind: "on"; event: string; fn: Function }
    | { kind: "pipe"; event: string; fn: Function };
  const listeners: ListenerEntry[] = [];

  /** What was sent to pi → what you typed, to list your prompts without the
   *  context agent-sh put before them. */
  const typed = new Map<string, string>();
  const typedText = (sent: string): string =>
    typed.get(sent) ?? (sent.replace(/^(?:\s*<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*?<\/\1>)+/, "").trim() || sent);

  const wireListeners = () => {
    const onSubmit = async (e: any) => {
      const { query, systemPrompt, jail, readOnly } = e;
      runPrompt = systemPrompt?.text ? systemPrompt : undefined;
      const dir = cwd();
      const want = jailWant(jail, readOnly);
      const key = runKey(dir, want);

      // The backend's own start may still be on its way: a query waits for
      // it (its failure is reported there).
      if (starting) await starting.catch(() => {});

      bus.emit("agent:query", { query });
      let started = false;
      const start = () => {
        if (!started) bus.emit("agent:processing-start", {});
        started = true;
      };

      if (key !== running?.key) {
        if (busy) {
          bus.emit("agent:error", { message: "pi: wait for the answer (or Ctrl-C) before changing its jail." });
          return;
        }
        start();
        // The jail is fixed when pi starts, and so is the folder. Same
        // folder: the conversation goes on from its session file. Another
        // folder is another conversation, which agent-sh announces itself.
        const sameFolder = running?.dir === dir;
        const carried = sameFolder ? await carryOut() : null;
        if (sameFolder) {
          const where = !want ? "back outside the jail" : want.readOnly ? "starting in a jail, the project read-only" : "starting in a jail";
          bus.emit("ui:info", { message: `(pi: ${where})` });
        }
        try {
          await switchTo(dir, want, carried);
        } catch (err) {
          bus.emit("agent:error", { message: `pi: ${err instanceof Error ? err.message : String(err)}` });
          bus.emit("agent:processing-done", {});
          return;
        }
      }
      const pi = running;
      if (!pi) {
        bus.emit("agent:error", { message: "pi: not running" });
        bus.emit("agent:processing-done", {});
        return;
      }

      // Inline producers raw — outputs already self-tag (<shell_events>...).
      const ctxText = String(call("query-context:build", e) ?? "").trim();
      const final = ctxText ? `${ctxText}\n\n${query}` : query;
      typed.set(final, query);

      writeRunFile(dir, want);

      const wasBusy = busy;
      try {
        if (!wasBusy) start();
        const data = await pi.rpc.request<{ disposition?: string }>({
          type: "prompt", message: final, ...(wasBusy ? { streamingBehavior: "followUp" } : {}),
        });
        // An extension command handled it: no run follows.
        if (!wasBusy && data?.disposition === "handled") bus.emit("agent:processing-done", {});
      } catch (err) {
        bus.emit("agent:error", { message: err instanceof Error ? err.message : String(err) });
        if (!wasBusy && !busy) bus.emit("agent:processing-done", {});
      }
    };

    const onCancel = async () => {
      await running?.rpc.request({ type: "abort" }).catch(() => {});
    };
    const onReset = async () => {
      await running?.rpc.request({ type: "new_session" }).catch(() => {});
      forkCache = [];
      // A fresh conversation is a session file of its own: keep that one, so
      // a pi started here later does not open the one just left behind.
      await keepSessionFile();
    };

    // Esc on an empty agent prompt: your prompts in pi's session tree, and
    // going back to just before one (pi's own Esc Esc does the same).
    const onGetPrompts = (acc: { prompts: Array<{ id: string; text: string }> }) => {
      if (!running || busy) return acc;
      return { ...acc, prompts: forkCache.map((m) => ({ id: m.entryId, text: typedText(m.text) })) };
    };
    const onRewind = async ({ id }: { id: string }) => {
      if (!running || busy) {
        bus.emit("ui:error", { message: "pi: cannot go back while it is answering." });
        return;
      }
      try {
        // pi forks its session just before that prompt (as its own /fork does).
        const result = await running.rpc.request<{ cancelled?: boolean }>({ type: "fork", entryId: id });
        await refreshForks();
        // A fork writes a session file of its own: keep it, for a pi started
        // here later.
        await keepSessionFile();
        if (result?.cancelled) bus.emit("ui:error", { message: "pi: going back was cancelled." });
      } catch (err) {
        bus.emit("ui:error", { message: `pi: could not go back: ${err instanceof Error ? err.message : String(err)}` });
      }
    };

    // config:get-models is a sync pipe (an async listener there is rejected),
    // so answer from the cache and refresh it for the next ask.
    const onListModels = () => {
      void refreshRpcModels();
      return { models: modelCache.slice(), active: rpcModel };
    };

    const onSwitchModel = async ({ id, provider, persist }: { id: string; provider?: string; persist?: boolean }) => {
      const pi = running;
      if (!pi) {
        bus.emit("ui:error", { message: "pi: not running" });
        return;
      }
      const candidates = modelCache.filter((m) => m.id === id && (!provider || m.provider === provider));
      if (candidates.length > 1) {
        bus.emit("ui:error", { message: `Ambiguous model "${id}". Use one of: ${candidates.map((m) => `${m.id}@${m.provider}`).join(", ")}` });
        return;
      }
      const chosen = candidates[0] ?? (provider ? { id, provider } : null);
      if (!chosen) {
        bus.emit("ui:error", { message: `Unknown model: ${id}` });
        return;
      }
      try {
        const model = await pi.rpc.request<any>({ type: "set_model", provider: chosen.provider, modelId: chosen.id });
        rpcModel = { id: model?.id ?? chosen.id, provider: model?.provider ?? chosen.provider };
        bus.emit("agent:info", { name: "pi", version: piVersion(pi.program), model: `${rpcModel.provider}/${rpcModel.id}` });
        // Agent-mode presets switch per query (persist: false) and stay quiet.
        if (persist !== false) bus.emit("ui:info", { message: `Model: ${rpcModel.provider}: ${rpcModel.id}` });
        bus.emit("config:changed", {});
      } catch (err) {
        bus.emit("ui:error", { message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}` });
      }
    };

    const onGetThinking = () => ({ level: rpcThinking, levels: [...PI_THINKING_LEVELS], supported: true });

    const onSetThinking = ({ level }: { level: string }) => {
      if (!running) return;
      if (!(PI_THINKING_LEVELS as readonly string[]).includes(level)) {
        bus.emit("ui:error", {
          message: `Unknown thinking level: ${level}. Use: ${PI_THINKING_LEVELS.join(", ")}`,
        });
        return;
      }
      running.rpc.request({ type: "set_thinking_level", level }).then(
        () => { rpcThinking = level; bus.emit("config:changed", {}); },
        (err: unknown) => bus.emit("ui:error", { message: `pi: ${err instanceof Error ? err.message : String(err)}` }),
      );
    };

    bus.on("agent:submit", onSubmit);
    bus.on("agent:cancel-request", onCancel);
    bus.on("agent:reset-session", onReset);
    bus.on("agent:rewind" as any, onRewind as any);
    bus.on("config:switch-model", onSwitchModel as any);
    bus.on("config:set-thinking", onSetThinking as any);
    bus.onPipe("config:get-models", onListModels as any);
    bus.onPipe("config:get-thinking", onGetThinking as any);
    bus.onPipe("agent:get-prompts" as any, onGetPrompts as any);
    listeners.push(
      { kind: "on", event: "agent:submit", fn: onSubmit },
      { kind: "on", event: "agent:cancel-request", fn: onCancel },
      { kind: "on", event: "agent:reset-session", fn: onReset },
      { kind: "on", event: "agent:rewind", fn: onRewind },
      { kind: "pipe", event: "agent:get-prompts", fn: onGetPrompts },
      { kind: "on", event: "config:switch-model", fn: onSwitchModel },
      { kind: "on", event: "config:set-thinking", fn: onSetThinking },
      { kind: "pipe", event: "config:get-models", fn: onListModels },
      { kind: "pipe", event: "config:get-thinking", fn: onGetThinking },
    );
  };

  const unwireListeners = () => {
    for (const { kind, event, fn } of listeners) {
      if (kind === "pipe") bus.offPipe(event as any, fn as any);
      else bus.off(event as any, fn as any);
    }
    listeners.length = 0;
  };

  /** /compact and /context, pi's own session commands. */
  const registerCommands = () => {
    bus.emit("command:register", {
      name: "/compact",
      description: "Compact pi's session context",
      handler: async () => {
        if (!running) return;
        try {
          await running.rpc.request({ type: "compact" });
          bus.emit("ui:info", { message: "(compacted)" });
        } catch (err) {
          bus.emit("ui:info", {
            message: `(${err instanceof Error ? err.message : String(err)})`,
          });
        }
      },
    });
    bus.emit("command:register", {
      name: "/context",
      description: "Show pi's context budget usage",
      handler: async () => {
        if (!running) return;
        type Usage = { tokens: number | null; contextWindow: number; percent: number | null };
        const usage = (await running.rpc.request<{ contextUsage?: Usage }>({ type: "get_session_stats" }).catch(() => null))?.contextUsage;
        if (!usage || usage.tokens == null) {
          bus.emit("ui:info", { message: "Context: not available yet" });
          return;
        }
        const pct = usage.percent ?? (usage.contextWindow > 0
          ? Math.round((usage.tokens / usage.contextWindow) * 100)
          : 0);
        bus.emit("ui:info", {
          message: `Active context: ~${usage.tokens.toLocaleString()} tokens / ${usage.contextWindow.toLocaleString()} budget (${pct}%)`,
        });
      },
    });
  };

  bus.emit("agent:register-backend", {
    name: "pi",
    // Mode system prompts reach pi through rpc-extension.js; a jail holds the
    // whole of pi (it runs as a process of its own), and read-only is that
    // jail with the project read-only. Terminal-only stays undeclared: pi's
    // own tools are not sandboxed, so it goes to ash rather than run
    // unrestricted (as read-only does where no jail can be built).
    capabilities: {
      systemPrompt: true,
      get jail() { return jailAvailable(); },
      get readOnly() { return jailAvailable(); },
    },
    // The list pi gave at its last start or /model, also while another
    // backend is active (agent-sh's prompt picker: ← then ↑/↓).
    models: () => modelCache.slice(),
    start: async () => {
      wireListeners();
      registerCommands();
      const dir = cwd();
      // pi starts now, in the folder agent-sh gives it, so its models and
      // agent:info are there before the first query.
      //
      // Coming back to pi in the folder it was left in (another backend was
      // active meanwhile): its conversation goes on from the session file
      // kept there. Another folder is another conversation, which agent-sh
      // announces itself, so a session file kept for one is of no use.
      const kept = session;
      const carried = kept && kept.dir === dir && existsSync(kept.file) ? kept.file : null;
      // Used once: a start carries what was there, and says itself where the
      // conversation goes on (startRpc keeps that).
      session = null;
      starting = startRpc(dir, null, carried);
      await starting.catch((err) => {
        bus.emit("ui:error", { message: `pi: ${err instanceof Error ? err.message : String(err)}` });
      });
    },
    kill: () => {
      bus.emit("command:unregister", { name: "/compact" });
      bus.emit("command:unregister", { name: "/context" });
      unwireListeners();
      const old = running;
      running = null;
      starting = null;
      // pi stops, but its session folder and the session file kept for this
      // folder stay: switched away to another backend and back, pi finds its
      // conversation still there. The folder goes when agent-sh exits.
      if (old) void old.rpc.stop();
      // modelCache stays: it answers `models` while pi is inactive, and the
      // next start refreshes it (config:get-models checks the session first).
    },
  });
}
