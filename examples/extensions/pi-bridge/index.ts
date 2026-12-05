/**
 * Pi bridge — runs pi's full coding agent in-process as agent-sh's backend.
 * Pure protocol translator between pi's event stream and agent-sh's bus.
 *
 * Targets @earendil-works/pi-* v1.x (the renamed/rescoped pi packages):
 *  - createAgentSessionServices/createAgentSessionFromServices/createAgentSessionRuntime
 *    + getAgentDir (runtime needs an explicit agentDir)
 *  - modelRegistry → modelRuntime; getAvailable() is async, getModel(provider, id)
 *  - session.bindExtensions({}) once per session (and re-subscribe after newSession)
 *  - prompt() during a run rejects: mid-run submits queue via followUp()
 *  - agent_end fires per agent run; agent_settled fires once the queue/retries
 *    drain — response text ends at agent_end, the spinner ends at agent_settled
 *
 * Jail (`j`): pi then runs as a process of its own in agent-sh's jail
 * (`pi --mode rpc`, the same pi package), the session carried over (a
 * session file in a private folder), and back in-process outside it. Its
 * ~/.pi/agent is shared, settings, trust and extensions read-only;
 * rpc-extension.js gives it suggest_command and the mode prompt there.
 *
 * Setup:
 *   npm install @earendil-works/pi-agent-core @earendil-works/pi-ai @earendil-works/pi-coding-agent
 *
 * Usage:
 *   agent-sh -e examples/extensions/pi-bridge
 */
import {
  createAgentSessionServices,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  getAgentDir,
  parseSessionEntries,
  SessionManager,
  VERSION as PI_VERSION,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "agent-sh/types";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { diffLines } from "diff";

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

/** What the host's `sandbox:jail-spawn` gives back (see agent-sh's jail-harness.ts). */
interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  check(): { note: string };
  done(): { note: string };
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

type DiffLineRecord = { type: "context" | "added" | "removed"; oldNo: number | null; newNo: number | null; text: string };
type DiffHunkRecord = { lines: DiffLineRecord[] };
type DiffResultRecord = { hunks: DiffHunkRecord[]; added: number; removed: number; isIdentical: boolean; isNewFile: boolean };

function buildDiffFromTexts(oldText: string, newText: string, isNewFile: boolean): DiffResultRecord | null {
  if (oldText === newText) return null;
  const changes = diffLines(oldText, newText);
  const allLines: DiffLineRecord[] = [];
  let oldNo = 0;
  let newNo = 0;
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    const lines = change.value.replace(/\n$/, "").split("\n");
    for (const text of lines) {
      if (change.added) {
        newNo++;
        allLines.push({ type: "added", oldNo: null, newNo, text });
        added++;
      } else if (change.removed) {
        oldNo++;
        allLines.push({ type: "removed", oldNo, newNo: null, text });
        removed++;
      } else {
        oldNo++;
        newNo++;
        allLines.push({ type: "context", oldNo, newNo, text });
      }
    }
  }
  if (allLines.length === 0) return null;
  return {
    hunks: [{ lines: allLines }],
    added,
    removed,
    isIdentical: false,
    isNewFile,
  };
}

// Pi's edit returns a custom diff string: prefix(+/-/space) + lineNum + " " + text, "..." between hunks.
function parsePiDiff(raw: unknown): DiffResultRecord | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const hunks: DiffHunkRecord[] = [];
  let current: DiffLineRecord[] = [];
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
  const cwd = process.cwd();

  let session: any = null;
  let runtime: any = null;
  let modelRuntime: any = null;
  let booting = true;

  // ThinkingLevel's TS schema is minimal|low|medium|high|xhigh|max, but session
  // persistence treats "off" (no thinking) as the default state and accepts it
  // at runtime — pi's own persisted session context uses exactly that value.
  const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

  /** The agent mode's system prompt for the query being sent (agent:submit's
   *  systemPrompt); pi's before_agent_start hook applies it to that run. */
  let runPrompt: { text: string; mode: "append" | "replace" } | undefined;

  /**
   * Gives pi what agent-sh modes need: a mode's system prompt per run
   * (appended as an <agent_sh_mode> section, or replacing the prompt) and
   * suggest_command, which stages a command at the user's shell prompt.
   */
  const agentShExtension = {
    name: "agent-sh",
    hidden: true,
    factory: (pi: any) => {
      pi.on("before_agent_start", (event: any) => {
        const mode = runPrompt;
        if (!mode) return undefined;
        if (mode.mode === "replace") return { systemPrompt: mode.text };
        event.systemPromptOptions.sections = {
          ...(event.systemPromptOptions.sections ?? {}),
          agent_sh_mode: mode.text,
        };
        return undefined;
      });
      pi.registerTool({
        name: "suggest_command",
        label: "suggest command",
        description:
          "Stage a shell command at the user's prompt. After this response completes, the " +
          "command appears in their shell prompt, ready to edit or run with Enter. Use it " +
          "whenever the user asks for a command, instead of telling them to copy-paste one. " +
          "Only the most recent call matters. Call with an empty string to clear.",
        promptSnippet: "suggest_command: stage one shell command at the user's prompt for them to run",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "The command; multi-line commands are joined into one line." },
          },
          required: ["command"],
        },
        async execute(_toolCallId: string, params: { command?: string }) {
          const command = String(params?.command ?? "").trim().replace(/\n/g, " ");
          bus.emit("shell:queue-command", { command });
          const text = command ? `Will place at the shell prompt: ${command}` : "Cleared pending command suggestion.";
          return { content: [{ type: "text", text }], details: undefined };
        },
      });
    },
  };

  // Pi's tool_execution_end omits `args` — cache from start so the end handler can use the path.
  const pendingArgs = new Map<string, any>();
  /** The output each running tool has shown so far. */
  const shownOutput = new Map<string, string>();
  // Snapshot disk content before pi writes; diffed against args.content at end.
  const pendingWriteSnapshot = new Map<string, { oldContent: string; isNewFile: boolean }>();

  // agent-sh asks for the model list through a synchronous pipe
  // (config:get-models: /model, its completion), but pi 1.x lists models
  // asynchronously. Keep a copy, filled at boot and refreshed on every ask.
  let modelCache: Array<{ id: string; provider: string }> = [];
  let refreshing: Promise<void> | null = null;
  const refreshModels = (): Promise<void> => {
    if (!modelRuntime) return Promise.resolve();
    if (!refreshing) {
      const source = modelRuntime;
      refreshing = Promise.resolve()
        .then(() => source.getAvailable())
        .then((all: any[]) => {
          if (source === modelRuntime) {
            modelCache = all.map((m) => ({ id: m.id, provider: m.provider }));
          }
        }, () => { /* keep the last good list */ })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  };

  let fullResponseText = "";
  // Between agent_start and agent_settled the session cannot take a fresh
  // prompt() — mid-run submits queue via followUp() instead.
  let busy = false;
  let unsubscribe: (() => void) | undefined;

  const handleEvent = (event: AgentSessionEvent): void => {
    switch (event.type) {
      case "agent_start":
        busy = true;
        fullResponseText = "";
        break;

      case "message_update": {
        const ame = (event as any).assistantMessageEvent;
        if (ame.type === "text_delta") {
          bus.emitTransform("agent:response-chunk", {
            blocks: [{ type: "text" as const, text: ame.delta }],
          });
          fullResponseText += ame.delta;
        } else if (ame.type === "thinking_delta") {
          bus.emit("agent:thinking-chunk", { text: ame.delta });
        }
        break;
      }

      case "message_end": {
        // Synthesize agent:tool-batch so tui-renderer groups parallel tool calls under one header.
        const msg = (event as any).message;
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
        const ev = event as any;
        if (ev.toolCallId) pendingArgs.set(ev.toolCallId, ev.args);
        if (ev.toolName === "write" && ev.toolCallId && typeof ev.args?.path === "string") {
          const abs = resolvePath(cwd, ev.args.path);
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
        const ev = event as any;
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
        const ev = event as any;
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
            const built = buildDiffFromTexts(snap.oldContent, newContent, snap.isNewFile);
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

  // Subscriptions belong to one AgentSession — rebind whenever the runtime
  // replaces it (newSession/switchSession/fork), and bind extensions
  // (session_start wiring, e.g. MCP servers) per session.
  const bindSession = async (): Promise<void> => {
    unsubscribe?.();
    unsubscribe = undefined;
    session = runtime?.session;
    if (!session) return;
    await session.bindExtensions({});
    unsubscribe = session.subscribe(handleEvent);
  };

  /** In-process pi; `carried`: a session file to go on from (pi ran jailed). */
  const boot = async (carried?: string | null) => {
    try {
      const services = await createAgentSessionServices({
        cwd,
        resourceLoaderOptions: { extensionFactories: [agentShExtension] },
      });
      modelRuntime = services.modelRuntime;
      const entries = carried && existsSync(carried) ? parseSessionEntries(readFileSync(carried, "utf8")) : undefined;
      const sessionManager = SessionManager.inMemory(cwd, undefined, entries);

      const createRuntime = async (opts: any) => {
        const result = await createAgentSessionFromServices({
          services,
          sessionManager: opts.sessionManager ?? sessionManager,
          sessionStartEvent: opts.sessionStartEvent,
        });
        return { ...result, services, diagnostics: services.diagnostics };
      };

      runtime = await createAgentSessionRuntime(createRuntime, {
        cwd,
        agentDir: getAgentDir(),
        sessionManager,
      });
      await bindSession();
      await refreshModels();

      booting = false;
      const m = session?.model;
      bus.emit("agent:info", {
        name: "pi",
        version: PI_VERSION,
        model: m ? `${m.provider}/${m.id}` : undefined,
      });
    } catch (err) {
      booting = false;
      bus.emit("ui:error", {
        message: `pi-bridge: failed to initialize — ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  // ── pi in the jail: a process of its own, spoken to in RPC ──────────

  /** Whether the host can build a jail here (older hosts cannot). */
  const jailAvailable = (): boolean => {
    try {
      return (call("sandbox:jail-status") as { available?: boolean } | null)?.available === true;
    } catch {
      return false;
    }
  };

  let rpc: PiRpc | null = null;
  /** The jail it runs in (its options as JSON) and what that jail reports. */
  let rpcKey: string | null = null;
  let rpcJail: JailSpawn | null = null;
  let rpcModel: { id: string; provider: string } | null = null;
  let rpcThinking = "off";
  /** pi's prompts to go back to (agent:get-prompts asks synchronously). */
  let forkCache: Array<{ entryId: string; text: string }> = [];
  /** Private folder: its sessions and the run file, bound into the jail. */
  let piDir: string | null = null;
  const runFile = (): string => join(piDir!, "run.json");

  /** pi's RPC launcher, from the same package as in-process pi. */
  const rpcEntry = (): string => fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
  const RPC_EXTENSION = fileURLToPath(new URL("./rpc-extension.js", import.meta.url));

  /** How pi runs now: "plain" in-process, a jail's options, or null (not running). */
  const runningKey = (): string | null => (rpc ? rpcKey : session ? "plain" : null);

  const refreshForks = async (): Promise<void> => {
    if (!rpc) return;
    try {
      const data = await rpc.request<{ messages?: Array<{ entryId: string; text: string }> }>({ type: "get_fork_messages" });
      forkCache = Array.isArray(data?.messages) ? data.messages : [];
    } catch { /* keep the last list */ }
  };

  const refreshRpcModels = async (): Promise<void> => {
    if (!rpc) return;
    try {
      const data = await rpc.request<{ models?: any[] }>({ type: "get_available_models" });
      modelCache = (data?.models ?? []).map((m) => ({ id: m.id, provider: m.provider }));
    } catch { /* keep the last list */ }
  };

  /** An event from jailed pi: suggest_command is staged here (its extension
   *  cannot reach agent-sh), the rest as from in-process pi. */
  const onRpcEvent = (event: any): void => {
    if (event?.type === "tool_execution_start" && event.toolName === "suggest_command") {
      bus.emit("shell:queue-command", { command: String(event.args?.command ?? "").trim().replace(/\n/g, " ") });
    }
    if (event?.type === "agent_settled") {
      // Before the turn ends, so the note comes above the prompt.
      const note = rpcJail?.check().note;
      if (note) bus.emit("ui:info", { message: note });
      void refreshForks();
    }
    handleEvent(event as AgentSessionEvent);
  };

  /** Extension dialogs have no one to answer them here: cancelled. Notices are shown. */
  const onRpcUi = (request: any): void => {
    if (["select", "confirm", "input", "editor"].includes(request?.method)) {
      rpc?.send({ type: "extension_ui_response", id: request.id, cancelled: true });
    } else if (request?.method === "notify" && typeof request.message === "string") {
      bus.emit(request.notifyType === "error" ? "ui:error" : "ui:info", { message: `pi: ${request.message}` });
    }
  };

  /** pi in a jail (`readOnly`: the project read-only, for r), going on from
   *  `carried` (a session file) when given. */
  const startRpc = async (want: JailWant, carried: string | null): Promise<void> => {
    piDir ??= mkdtempSync(join(tmpdir(), "agent-sh-pi-"));
    const argv = [
      process.execPath, rpcEntry(),
      "--session-dir", piDir,
      ...(carried ? ["--session", carried] : []),
      "-e", RPC_EXTENSION,
    ];
    const made = call("sandbox:jail-spawn", {
      argv, cwd, env: process.env, extraEnv: { AGENT_SH_PI_RUN: runFile() }, harness: "pi",
      jail: want.jail, readOnlyProject: want.readOnly, own: [piDir], support: [dirname(RPC_EXTENSION)],
    }) as JailSpawn | { error: string } | null | undefined;
    if (!made || "error" in made) throw new Error(`no jail: ${made && "error" in made ? made.error : "this agent-sh cannot build one"}`);
    const proc = spawn(made.file, made.args, { cwd, env: made.env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1500); });
    const client = new PiRpc(proc, onRpcEvent, onRpcUi);
    // agent-sh leaving takes it along.
    const stopWithUs = () => { if (proc.exitCode === null) proc.kill(); };
    process.once("exit", stopWithUs);
    proc.once("error", (err) => client.fail(new Error(`pi: cannot start: ${err.message}`)));
    proc.once("close", (code, signal) => {
      process.off("exit", stopWithUs);
      const tail = stderr.trim().split("\n").slice(-6).join("\n");
      client.fail(new Error(`pi stopped (${signal ?? `exit code ${code}`})${tail ? `:\n${tail}` : ""}`));
      const note = made.done().note;
      if (note) bus.emit("ui:info", { message: note });
      if (rpc !== client) return;
      rpc = null;
      rpcJail = null;
      if (busy) {
        busy = false;
        bus.emit("agent:error", { message: `pi stopped (${signal ?? `exit code ${code}`})${tail ? `:\n${tail}` : ""}` });
        bus.emit("agent:processing-done", {});
      }
    });
    rpc = client;
    rpcKey = JSON.stringify(want);
    rpcJail = made;
    const state = await client.request<any>({ type: "get_state" }, 30_000);
    rpcModel = state?.model ? { id: state.model.id, provider: state.model.provider } : null;
    rpcThinking = typeof state?.thinkingLevel === "string" ? state.thinkingLevel : "off";
    await Promise.all([refreshRpcModels(), refreshForks()]);
    bus.emit("agent:info", { name: "pi", version: PI_VERSION, model: rpcModel ? `${rpcModel.provider}/${rpcModel.id}` : undefined });
  };

  /** The conversation so far, as a session file the next pi can open (null: nothing said yet). */
  const carryOut = async (): Promise<string | null> => {
    if (rpc) {
      try {
        const state = await rpc.request<any>({ type: "get_state" }, 10_000);
        return typeof state?.sessionFile === "string" && existsSync(state.sessionFile) ? state.sessionFile : null;
      } catch {
        return null;
      }
    }
    const manager = runtime?.session?.sessionManager;
    const header = manager?.getHeader?.();
    const entries = manager?.getEntries?.() ?? [];
    if (!header || entries.length === 0) return null;
    piDir ??= mkdtempSync(join(tmpdir(), "agent-sh-pi-"));
    const file = join(piDir, `carried-${Date.now()}.jsonl`);
    writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
    return file;
  };

  /** pi restarted in a jail, or back in-process (null), the session kept. */
  const switchTo = async (want: JailWant | null): Promise<void> => {
    const carried = await carryOut();
    if (rpc) {
      const old = rpc;
      rpc = null;
      rpcJail = null;
      await old.stop();
    } else if (runtime) {
      unsubscribe?.();
      unsubscribe = undefined;
      runtime.dispose();
      runtime = null;
      session = null;
      modelRuntime = null;
    }
    forkCache = [];
    if (want) await startRpc(want, carried);
    else {
      await boot(carried);
      if (!session) throw new Error("pi did not start");
    }
  };

  type ListenerEntry =
    | { kind: "on"; event: string; fn: Function }
    | { kind: "pipe"; event: string; fn: Function };
  const listeners: ListenerEntry[] = [];

  /** What was sent to pi → what you typed, to list your prompts without the
   *  context agent-sh put before them. */
  const typed = new Map<string, string>();
  const typedText = (sent: string): string =>
    typed.get(sent) ?? (sent.replace(/^(?:\s*<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*?<\/\1>)+\s*/, "").trim() || sent);

  const wireListeners = () => {
    const onSubmit = async ({ query, systemPrompt, jail, readOnly }: any) => {
      runPrompt = systemPrompt?.text ? systemPrompt : undefined;
      if (!session && !rpc && booting) {
        bus.emit("agent:error", { message: "pi is still starting up..." });
        bus.emit("agent:processing-done", {});
        return;
      }

      bus.emit("agent:query", { query });
      let started = false;
      const start = () => {
        if (!started) bus.emit("agent:processing-start", {});
        started = true;
      };

      // A jail is fixed when pi starts: another one (j, r or w flipped, or
      // none) restarts it, the conversation carried over. Read-only is a jail
      // with the project read-only (pi's own tools are not sandboxed).
      const want = jailWant(jail, readOnly);
      const key = want ? JSON.stringify(want) : "plain";
      if (key !== runningKey()) {
        if (busy) {
          bus.emit("agent:error", { message: "pi: wait for the answer (or Ctrl-C) before changing its jail." });
          return;
        }
        start();
        const where = !want ? "back outside the jail" : want.readOnly ? "starting in a jail, the project read-only" : "starting in a jail";
        bus.emit("ui:info", { message: `(pi: ${where})` });
        try {
          await switchTo(want);
        } catch (err) {
          bus.emit("agent:error", { message: `pi: ${err instanceof Error ? err.message : String(err)}` });
          bus.emit("agent:processing-done", {});
          return;
        }
      }

      // Inline producers raw — outputs already self-tag (<shell_events>...).
      const ctxText = String(call("query-context:build") ?? "").trim();
      const final = ctxText ? `${ctxText}\n\n${query}` : query;
      typed.set(final, query);

      if (rpc) {
        // Jailed pi reads the mode prompt and its jail's notes for this run.
        let jailText = "";
        try {
          const info = call("sandbox:jail-instructions", {
            cwd, jail: want!.jail, readOnlyProject: want!.readOnly, harness: "pi", shell: "bash", suggest: "suggest_command",
          }) as { text?: unknown } | null;
          if (typeof info?.text === "string") jailText = info.text;
        } catch { /* an older host: no notes */ }
        writeFileSync(runFile(), JSON.stringify({ mode: runPrompt ?? null, jail: jailText }));
        const wasBusy = busy;
        try {
          if (!wasBusy) start();
          const data = await rpc.request<{ disposition?: string }>({
            type: "prompt", message: final, ...(wasBusy ? { streamingBehavior: "followUp" } : {}),
          });
          // An extension command handled it: no run follows.
          if (!wasBusy && data?.disposition === "handled") bus.emit("agent:processing-done", {});
        } catch (err) {
          bus.emit("agent:error", { message: err instanceof Error ? err.message : String(err) });
          if (!wasBusy && !busy) bus.emit("agent:processing-done", {});
        }
        return;
      }

      try {
        if (busy) {
          // pi 1.x rejects prompt() mid-run; queue the submit instead.
          await session.followUp(final);
        } else {
          start();
          await session.prompt(final);
        }
      } catch (err) {
        bus.emit("agent:error", {
          message: err instanceof Error ? err.message : String(err),
        });
        if (!busy) bus.emit("agent:processing-done", {});
      }
    };

    const onCancel = async () => {
      if (rpc) await rpc.request({ type: "abort" }).catch(() => {});
      else await session?.abort();
    };
    const onReset = async () => {
      if (rpc) {
        await rpc.request({ type: "new_session" }).catch(() => {});
        forkCache = [];
        return;
      }
      await runtime?.newSession();
      await bindSession();
    };

    // Esc on an empty agent prompt: your prompts in pi's session tree, and
    // going back to just before one (pi's own Esc Esc does the same).
    const onGetPrompts = (acc: { prompts: Array<{ id: string; text: string }> }) => {
      if (rpc) return busy ? acc : { ...acc, prompts: forkCache.map((m) => ({ id: m.entryId, text: typedText(m.text) })) };
      if (!session || busy || typeof session.getUserMessagesForForking !== "function") return acc;
      const prompts = (session.getUserMessagesForForking() as Array<{ entryId: string; text: string }>)
        .map((m) => ({ id: m.entryId, text: typedText(m.text) }));
      return { ...acc, prompts };
    };
    const onRewind = async ({ id }: { id: string }) => {
      if ((!session && !rpc) || busy) {
        bus.emit("ui:error", { message: "pi: cannot go back while it is answering." });
        return;
      }
      try {
        // Jailed pi forks its session just before that prompt (as its own
        // /fork does); in-process pi moves in its session tree.
        const result = rpc ? await rpc.request<{ cancelled?: boolean }>({ type: "fork", entryId: id }) : await session.navigateTree(id);
        if (rpc) await refreshForks();
        if (result?.cancelled) bus.emit("ui:error", { message: "pi: going back was cancelled." });
      } catch (err) {
        bus.emit("ui:error", { message: `pi: could not go back: ${err instanceof Error ? err.message : String(err)}` });
      }
    };

    // config:get-models is a sync pipe (an async listener there is rejected),
    // so answer from the cache and refresh it for the next ask.
    const onListModels = () => {
      if (rpc) {
        void refreshRpcModels();
        return { models: modelCache.slice(), active: rpcModel };
      }
      if (!session || !modelRuntime) return { models: [], active: null };
      void refreshModels();
      const cur = session.model;
      return {
        models: modelCache.slice(),
        active: cur ? { id: cur.id, provider: cur.provider } : null,
      };
    };

    const onSwitchModel = async ({ id, provider, persist }: { id: string; provider?: string; persist?: boolean }) => {
      if (rpc) {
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
          const model = await rpc.request<any>({ type: "set_model", provider: chosen.provider, modelId: chosen.id });
          rpcModel = { id: model?.id ?? chosen.id, provider: model?.provider ?? chosen.provider };
          bus.emit("agent:info", { name: "pi", version: PI_VERSION, model: `${rpcModel.provider}/${rpcModel.id}` });
          if (persist !== false) bus.emit("ui:info", { message: `Model: ${rpcModel.provider}: ${rpcModel.id}` });
          bus.emit("config:changed", {});
        } catch (err) {
          bus.emit("ui:error", { message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}` });
        }
        return;
      }
      if (!session || !modelRuntime) return;
      let full: any = provider ? modelRuntime.getModel(provider, id) : null;
      if (!full) {
        const all = (await modelRuntime.getAvailable()) as any[];
        const candidates = all.filter((m: any) => m.id === id && (!provider || m.provider === provider));
        if (candidates.length === 0) {
          bus.emit("ui:error", { message: `Unknown model: ${provider ?? ""}:${id}` });
          return;
        }
        if (candidates.length > 1) {
          const opts = candidates.map((m: any) => `${m.id}@${m.provider}`).join(", ");
          bus.emit("ui:error", { message: `Ambiguous model "${id}". Use one of: ${opts}` });
          return;
        }
        full = candidates[0];
      }
      try {
        await session.setModel(full);
        bus.emit("agent:info", {
          name: "pi",
          version: PI_VERSION,
          model: `${full.provider}/${full.id}`,
        });
        // Agent-mode presets switch per query (persist: false) and stay quiet.
        if (persist !== false) bus.emit("ui:info", { message: `Model: ${full.provider}: ${full.id}` });
        bus.emit("config:changed", {});
      } catch (err) {
        bus.emit("ui:error", {
          message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    };

    const onGetThinking = () => {
      const level = rpc ? rpcThinking : session?.thinkingLevel ?? "off";
      return { level, levels: [...PI_THINKING_LEVELS], supported: true };
    };

    const onSetThinking = ({ level }: { level: string }) => {
      if (!session && !rpc) return;
      if (!(PI_THINKING_LEVELS as readonly string[]).includes(level)) {
        bus.emit("ui:error", {
          message: `Unknown thinking level: ${level}. Use: ${PI_THINKING_LEVELS.join(", ")}`,
        });
        return;
      }
      if (rpc) {
        rpc.request({ type: "set_thinking_level", level }).then(
          () => { rpcThinking = level; bus.emit("config:changed", {}); },
          (err: unknown) => bus.emit("ui:error", { message: `pi: ${err instanceof Error ? err.message : String(err)}` }),
        );
        return;
      }
      session.setThinkingLevel(level);
      bus.emit("config:changed", {});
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
    unsubscribe?.();
    unsubscribe = undefined;
  };

  bus.emit("agent:register-backend", {
    name: "pi",
    // Mode system prompts reach pi through before_agent_start; a jail holds
    // the whole of pi (run in RPC), and read-only is that jail with the
    // project read-only. Terminal-only stays undeclared: pi's own tools are
    // not sandboxed, so it goes to ash rather than run unrestricted (as
    // read-only does where no jail can be built).
    capabilities: {
      systemPrompt: true,
      get jail() { return jailAvailable(); },
      get readOnly() { return jailAvailable(); },
    },
    // The list pi gave at its last boot or /model, also while another
    // backend is active (agent-sh's prompt picker: ← then ↑/↓).
    models: () => {
      void refreshModels();
      return modelCache.slice();
    },
    start: async () => {
      await boot();
      wireListeners();
      bus.emit("command:register", {
        name: "/compact",
        description: "Compact pi's session context",
        handler: async () => {
          if (!session && !rpc) return;
          try {
            if (rpc) await rpc.request({ type: "compact" });
            else await session.compact();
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
          if (!session && !rpc) return;
          type Usage = { tokens: number | null; contextWindow: number; percent: number | null };
          const usage = rpc
            ? (await rpc.request<{ contextUsage?: Usage }>({ type: "get_session_stats" }).catch(() => null))?.contextUsage
            : session.getContextUsage() as Usage | undefined;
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
    },
    kill: () => {
      bus.emit("command:unregister", { name: "/compact" });
      bus.emit("command:unregister", { name: "/context" });
      unwireListeners();
      runtime?.dispose();
      session = null;
      runtime = null;
      modelRuntime = null;
      if (rpc) {
        const old = rpc;
        rpc = null;
        rpcJail = null;
        const dir = piDir;
        piDir = null;
        void old.stop().then(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
      } else if (piDir) {
        rmSync(piDir, { recursive: true, force: true });
        piDir = null;
      }
      // modelCache stays: it answers `models` while pi is inactive, and the
      // next boot refreshes it (config:get-models checks the session first).
      booting = true;
    },
  });
}
