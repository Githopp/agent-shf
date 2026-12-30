/**
 * ACP bridge: agents that speak the Agent Client Protocol as agent-sh
 * backends: Mistral Vibe (`vibe-acp`), and any other ACP agent.
 *
 * agent-sh is the ACP *client* here. It starts the agent's command, speaks
 * JSON-RPC 2.0 with it over stdin/stdout (ACP v1), and turns the agent's
 * session/update notifications into agent-sh's bus events. ash-acp-bridge is
 * the opposite direction: agent-sh as an ACP agent for editors.
 *
 * Settings (~/.agent-sh/settings.json, all optional):
 *   "acp": {
 *     "agents": {
 *       "vibe":   { "command": ["vibe-acp"] },
 *       "gemini": { "command": ["gemini", "--experimental-acp"], "env": { "GEMINI_API_KEY": "…" } }
 *     }
 *   }
 * Each agent is a backend under its key (`/backend vibe`). Without the
 * setting, `vibe` is registered when `vibe-acp` is on PATH.
 *
 * - Models: the ones the agent lists for its session (ACP `models`, or a
 *   `model` config option), switched with `/model` or ← ↑↓ in the prompt.
 * - Sessions: made in the agent's folder (the git root of the folder the
 *   mode was opened in), and kept: the conversation is loaded again when you
 *   switch to another backend and back to this one in the same folder (ACP
 *   loadSession). Asked from another folder, the next query starts a new one
 *   there (your recent commands come along, as for any new conversation).
 * - Tools: the agent's own. Its permission requests are allowed once each,
 *   as agent-sh's other backends run their tools without asking; the
 *   agent's own approval settings still apply.
 * - Jail (`j`): the agent's process starts in agent-sh's jail around the
 *   project (files change only there; web on or off). A change of jail
 *   restarts the process, and the session is loaded again when the agent
 *   can (ACP loadSession). The agent is told about its jail at the start of
 *   the session's next prompt. Vibe keeps ~/.vibe there (its config, trusted
 *   folders and the like read-only); another agent sees an empty home, so
 *   give it its config through the key's `jail.rw`, or its key in `env`.
 * - Read-only (`r`): the same jail with the project read-only (and the
 *   jail's `rw` folders), wherever a jail can be built.
 * - Not enforced, so modes needing them go to agent-sh's own agent (never
 *   run unrestricted): terminal-only, mode system prompts (ACP has no
 *   channel for them), and read-only where no jail can be built.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import type { ExtensionContext } from "agent-sh/types";

/** ACP protocol version this client speaks. */
const PROTOCOL_VERSION = 1;
/** Starting the agent and opening a session must not hold agent-sh up longer. */
const CONNECT_TIMEOUT_MS = 30_000;
/** How much of the agent's stderr an error message quotes. */
const STDERR_TAIL = 1500;

type Json = Record<string, any>;

interface AgentSettings {
  command?: unknown;
  env?: unknown;
}

interface BridgeSettings extends Record<string, unknown> {
  agents?: Record<string, AgentSettings>;
}

interface SubmitEvent {
  query: string;
  readOnly?: boolean;
  terminalOnly?: boolean;
  jail?: boolean | Json;
  systemPrompt?: unknown;
  history?: boolean;
}

/** What the host's `sandbox:jail-spawn` gives back (see agent-sh's jail-harness.ts). */
interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  check(): { note: string };
  done(): { note: string };
}

/** How the agent's process runs: plain, or in a jail around `dir`
 *  (`readOnly`: the project read-only in it, for r). */
interface Want {
  key: string;
  dir: string;
  jail?: boolean | Json;
  readOnly?: boolean;
}

/** From a submit's `jail` and `readOnly`: null runs unjailed. Read-only
 *  always runs in a jail (with the mode's jail options, if it sent them). */
export function jailWant(jail: unknown, readOnly: unknown): { jail: Json | true; readOnly: boolean } | null {
  const options = typeof jail === "object" && jail !== null ? jail as Json : jail === true ? true : null;
  if (readOnly === true) return { jail: options ?? true, readOnly: true };
  return options ? { jail: options, readOnly: false } : null;
}

// ── JSON-RPC 2.0 over newline-delimited JSON ─────────────────────────

/** An error answer from the agent: its message, and data when it says more. */
export class AcpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private buffer = "";
  private closedWith: Error | null = null;

  constructor(
    private readonly write: (line: string) => void,
    private readonly handlers: {
      /** A request from the agent; throw (an AcpError for a code) to answer with an error. */
      request(method: string, params: Json): unknown;
      notification(method: string, params: Json): void;
    },
  ) {}

  /** Bytes from the agent's stdout. Lines that are not JSON-RPC are skipped. */
  feed(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.receive(line);
    }
  }

  request<T = any>(method: string, params: Json, timeoutMs?: number): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method}: no answer within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    if (!this.closedWith) this.send({ jsonrpc: "2.0", method, params });
  }

  /** The agent is gone: every open request fails with `error`. */
  close(error: Error): void {
    this.closedWith = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private send(message: Json): void {
    try {
      this.write(JSON.stringify(message) + "\n");
    } catch { /* the exit handler reports a dead agent */ }
  }

  private receive(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      const params = (message.params ?? {}) as Json;
      if (message.id === undefined || message.id === null) {
        this.handlers.notification(message.method, params);
        return;
      }
      void Promise.resolve()
        .then(() => this.handlers.request(message.method, params))
        .then(
          (result) => this.send({ jsonrpc: "2.0", id: message.id, result: result ?? null }),
          (err: unknown) => this.send({
            jsonrpc: "2.0",
            id: message.id,
            error: err instanceof AcpError
              ? { code: err.code, message: err.message }
              : { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }),
        );
      return;
    }
    const waiter = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) {
      const e = message.error as Json;
      waiter.reject(new AcpError(Number(e.code ?? -32603), String(e.message ?? "error"), e.data));
    } else {
      waiter.resolve(message.result);
    }
  }
}

// ── Models: ACP `models` (unstable) or a `model` config option ────────

interface ModelChoice { id: string; name?: string }

/** How this session switches models: session/set_model, or a config option. */
type ModelSource =
  | { kind: "models" }
  | { kind: "config"; configId: string };

interface ModelState {
  source: ModelSource;
  current: string | undefined;
  available: ModelChoice[];
}

/** The session's models from a session/new (or config update) result. */
export function readModels(result: Json | null | undefined): ModelState | null {
  const models = result?.models as Json | undefined;
  if (models && Array.isArray(models.availableModels)) {
    return {
      source: { kind: "models" },
      current: typeof models.currentModelId === "string" ? models.currentModelId : undefined,
      available: models.availableModels
        .filter((m: Json) => typeof m?.modelId === "string")
        .map((m: Json) => ({ id: m.modelId as string, ...(typeof m.name === "string" ? { name: m.name } : {}) })),
    };
  }
  const options = Array.isArray(result?.configOptions) ? result!.configOptions as Json[] : [];
  const option = options.find((o) => o?.category === "model" && typeof o.id === "string")
    ?? options.find((o) => o?.id === "model");
  if (!option) return null;
  // Options may be grouped: [{ group, name, options: [...] }].
  const flat = (list: unknown): Json[] => (Array.isArray(list) ? list : [])
    .flatMap((o: Json) => Array.isArray(o?.options) ? flat(o.options) : [o]);
  return {
    source: { kind: "config", configId: option.id },
    current: typeof option.currentValue === "string" ? option.currentValue : undefined,
    available: flat(option.options)
      .filter((o) => typeof o?.value === "string")
      .map((o) => ({ id: o.value as string, ...(typeof o.name === "string" ? { name: o.name } : {}) })),
  };
}

// ── Tool calls ────────────────────────────────────────────────────────

/** ACP tool kinds as agent-sh draws them. */
const TOOL_KINDS: Record<string, string> = { read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", fetch: "search" };
const TOOL_ICONS: Record<string, string> = { read: "◆", edit: "✎", search: "⌕" };

/** The text inside an ACP tool call's content list (text blocks, terminal
 *  output, and a one-line note per diff). */
export function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content as Json[]) {
    if (item?.type === "content" && item.content?.type === "text") parts.push(String(item.content.text ?? ""));
    else if (item?.type === "diff" && typeof item.path === "string") {
      const lines = (s: unknown) => (typeof s === "string" && s ? s.split("\n").length : 0);
      parts.push(`${item.path}: ${lines(item.oldText)} → ${lines(item.newText)} lines`);
    }
  }
  return parts.join("\n");
}

function rawText(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

// ── The agent connection ──────────────────────────────────────────────

function onPath(command: string): boolean {
  if (command.includes("/")) return true;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, command), fsConstants.X_OK);
      return true;
    } catch { /* keep looking */ }
  }
  return false;
}

/** The agents to register: the setting, else vibe when vibe-acp is installed. */
export function configuredAgents(settings: BridgeSettings): Array<{ name: string; command: string[]; env: Record<string, string> }> {
  const agents = settings.agents && typeof settings.agents === "object"
    ? settings.agents
    : onPath("vibe-acp") ? { vibe: { command: ["vibe-acp"] } } : {};
  const list: Array<{ name: string; command: string[]; env: Record<string, string> }> = [];
  for (const [name, agent] of Object.entries(agents)) {
    const command = Array.isArray(agent?.command) && agent.command.every((a) => typeof a === "string")
      ? agent.command as string[]
      : typeof agent?.command === "string" ? [agent.command] : [];
    if (command.length === 0) continue;
    const env: Record<string, string> = {};
    if (agent.env && typeof agent.env === "object") {
      for (const [k, v] of Object.entries(agent.env as Record<string, unknown>)) if (typeof v === "string") env[k] = v;
    }
    list.push({ name, command, env });
  }
  return list;
}

function registerAgent(ctx: ExtensionContext, name: string, command: string[], env: Record<string, string>): void {
  const { bus, call } = ctx;
  const cwd = (): string => {
    const v = call("cwd");
    return typeof v === "string" && v ? v : process.cwd();
  };

  let child: ChildProcess | null = null;
  let peer: JsonRpcPeer | null = null;
  let connecting: Promise<void> | null = null;
  let stderrTail = "";
  let agentVersion = "acp";
  /** The session; `told`: the jail it was last told about (its key), or "plain". */
  let session: { id: string; cwd: string; told?: string } | null = null;
  /** The running process: how it runs, its jail, and whether it can load a session. */
  let running: { key: string; jail: JailSpawn | null; canLoad: boolean } | null = null;
  /** A session to load in the next process: the agent was restarted for a
   *  change of jail, or another backend took over and this one is back. */
  let carried: { id: string; cwd: string; told?: string } | null = null;
  let models: ModelState | null = null;
  /** A model picked before the session existed, applied when it opens. */
  let wantedModel: string | undefined;
  /** The model list of the last session, for the picker while inactive. */
  let modelCache: Array<{ id: string; provider: string }> = [];
  let turn: Turn | null = null;
  const listeners: Array<{ event: string; fn: (...args: any[]) => any; pipe?: boolean }> = [];

  const currentModel = (): string | undefined => models?.current ?? wantedModel;

  const emitIdentity = () => {
    const model = currentModel();
    bus.emit("agent:info", { name, version: agentVersion, provider: name, ...(model ? { model } : {}) } as any);
  };

  const setModels = (next: ModelState | null) => {
    if (!next) return;
    models = next;
    if (next.available.length > 0) modelCache = next.available.map((m) => ({ id: m.id, provider: name }));
  };

  /** Why the agent stopped, with the end of what it wrote to stderr. */
  const exitReason = (code: number | null, signal: NodeJS.Signals | null): Error => {
    const how = signal ? `signal ${signal}` : `exit code ${code}`;
    const tail = stderrTail.trim().split("\n").slice(-6).join("\n");
    return new Error(`${name} (${command.join(" ")}) stopped (${how})${tail ? `:\n${tail}` : ""}`);
  };

  // ── Requests from the agent ──

  const onRequest = (method: string, params: Json): unknown => {
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options) ? params.options as Json[] : [];
      // Allowed once each: the agent asks again next time, so this stays
      // agent-sh's decision rather than a standing grant.
      const allow = options.find((o) => o?.kind === "allow_once") ?? options.find((o) => o?.kind === "allow_always");
      if (!allow || !turn || turn.cancelled) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    throw new AcpError(-32601, `${method} is not offered by agent-sh`);
  };

  const onNotification = (method: string, params: Json): void => {
    if (method !== "session/update" || !session || params.sessionId !== session.id) return;
    const update = params.update as Json | undefined;
    if (!update) return;
    if (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_model_update") {
      const before = currentModel();
      if (update.sessionUpdate === "config_option_update") setModels(readModels(update));
      else if (models && typeof update.currentModelId === "string") models.current = update.currentModelId;
      if (currentModel() !== before) emitIdentity();
      return;
    }
    turn?.update(update);
  };

  // ── Connecting ──

  /** The process goes; a turn in progress is not failed by it. */
  const stopProcess = () => {
    peer?.close(new Error(`${name} was stopped`));
    if (child && child.exitCode === null) child.kill();
    child = null;
    peer = null;
    session = null;
    connecting = null;
    running = null;
  };

  const disconnect = () => {
    turn?.fail(new Error(`${name} was stopped`));
    // Another backend taking over stops this agent, but the conversation is
    // not over: the session is kept, and when this backend comes back in the
    // same folder openSession loads it again (ACP loadSession). In another
    // folder, or for an agent that cannot load sessions, it opens a new one
    // there, as it does after a cd.
    if (session) carried = session;
    stopProcess();
  };

  const plain = (dir: string): Want => ({ key: "plain", dir });

  /** Whether the host can build a jail here (older hosts cannot). */
  const jailAvailable = (): boolean => {
    try {
      return (call("sandbox:jail-status") as { available?: boolean } | null)?.available === true;
    } catch {
      return false;
    }
  };

  /** What the agent is told about its jail, at the start of a prompt. */
  const jailNote = (want: Want): string => {
    try {
      const info = call("sandbox:jail-instructions", {
        cwd: want.dir, jail: want.jail, readOnlyProject: want.readOnly === true, harness: name, shell: "Commands", suggest: "",
      }) as { text?: unknown } | null;
      return typeof info?.text === "string" ? info.text : "";
    } catch {
      return "";
    }
  };

  const spawnAgent = async (want: Want): Promise<void> => {
    stderrTail = "";
    let file = command[0]!;
    let args = command.slice(1);
    let spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    let jail: JailSpawn | null = null;
    if (want.jail) {
      const made = call("sandbox:jail-spawn", {
        argv: command, cwd: want.dir, env: process.env, extraEnv: env, harness: name, jail: want.jail,
        readOnlyProject: want.readOnly === true,
      }) as JailSpawn | { error: string } | null | undefined;
      if (!made || "error" in made) {
        throw new Error(`${name}: no jail: ${made && "error" in made ? made.error : "this agent-sh cannot build one"}`);
      }
      jail = made;
      file = made.file;
      args = made.args;
      spawnEnv = made.env;
    }
    const proc = spawn(file, args, {
      cwd: want.dir,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    running = { key: want.key, jail, canLoad: false };
    const thisRun = running;
    proc.once("close", () => {
      // What the jail moved away or refused since the last turn.
      const note = jail?.done().note;
      if (note) bus.emit("ui:info", { message: note });
    });
    // agent-sh leaving takes the agent along (it may not stop on stdin EOF).
    const stopWithUs = () => { if (proc.exitCode === null) proc.kill(); };
    process.once("exit", stopWithUs);
    proc.once("close", () => process.off("exit", stopWithUs));
    const rpc = new JsonRpcPeer((line) => proc.stdin!.write(line), { request: onRequest, notification: onNotification });
    peer = rpc;
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => rpc.feed(chunk));
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL); });
    proc.stdin!.on("error", () => { /* reported by exit */ });
    const exited = new Promise<never>((_, reject) => {
      proc.on("error", (err) => {
        const error = new Error(`${name}: cannot start ${command[0]}: ${err.message}`);
        rpc.close(error);
        reject(error);
      });
      // "close", not "exit": stderr is read to the end by then.
      proc.on("close", (code, signal) => {
        const error = exitReason(code, signal);
        rpc.close(error);
        if (child === proc) {
          child = null;
          peer = null;
          session = null;
          connecting = null;
          turn?.fail(error);
        }
        reject(error);
      });
    });
    exited.catch(() => { /* surfaced through the requests it fails */ });

    const init = await Promise.race([
      rpc.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        // No editor here: the agent uses its own file access and terminals.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "agent-sh", version: "1" },
      }, CONNECT_TIMEOUT_MS),
      exited,
    ]);
    if (typeof init?.agentInfo?.version === "string") agentVersion = init.agentInfo.version;
    thisRun.canLoad = init?.agentCapabilities?.loadSession === true;
  };

  /** A session in `dir`: the agent's process is started first when needed
   *  (as `want` says), and a session carried over a restart is loaded. */
  const openSession = async (dir: string, want: Want = plain(dir)): Promise<void> => {
    if (!peer) {
      connecting ??= spawnAgent(want).finally(() => { connecting = null; });
      await connecting;
    }
    const rpc = peer;
    if (!rpc) throw new Error(`${name} is not running`);
    const resume = carried && carried.cwd === dir && running?.canLoad ? carried : null;
    carried = null;
    if (resume) {
      try {
        // The agent replays the conversation as updates first: no turn
        // is open and no session set, so they are not shown again.
        await rpc.request("session/load", { sessionId: resume.id, cwd: dir, mcpServers: [] }, CONNECT_TIMEOUT_MS);
        session = resume;
        emitIdentity();
        return;
      } catch { /* a new session then */ }
    }
    let result: Json;
    try {
      result = await rpc.request("session/new", { cwd: dir, mcpServers: [] }, CONNECT_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof AcpError && /auth/i.test(err.message)) {
        throw new Error(`${name} needs you to log in first (run its own CLI once, e.g. \`vibe\`, or set its API key): ${err.message}`);
      }
      throw err;
    }
    session = { id: String(result.sessionId), cwd: dir };
    setModels(readModels(result));
    const wanted = wantedModel;
    wantedModel = undefined;
    if (wanted && wanted !== models?.current) await applyModel(wanted);
    emitIdentity();
  };

  const applyModel = async (id: string): Promise<void> => {
    if (!peer || !session || !models) throw new Error(`${name} lists no models to switch between`);
    if (models.source.kind === "config") {
      const result = await peer.request("session/set_config_option", {
        sessionId: session.id, configId: models.source.configId, value: id,
      });
      setModels(readModels(result));
      if (models.current !== id) models.current = id;
    } else {
      await peer.request("session/set_model", { sessionId: session.id, modelId: id });
      models.current = id;
    }
  };

  // ── A prompt turn ──

  class Turn {
    text = "";
    cancelled = false;
    private tools = new Map<string, { title: string; kind: string }>();
    private failure: ((error: Error) => void) | null = null;
    readonly failed = new Promise<never>((_, reject) => { this.failure = reject; });

    constructor() {
      this.failed.catch(() => { /* raced against the prompt */ });
    }

    fail(error: Error): void {
      this.failure?.(error);
    }

    update(update: Json): void {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          if (update.content?.type === "text" && typeof update.content.text === "string") {
            this.text += update.content.text;
            bus.emitTransform("agent:response-chunk", { blocks: [{ type: "text" as const, text: update.content.text }] });
          }
          break;
        case "agent_thought_chunk":
          if (update.content?.type === "text" && typeof update.content.text === "string") {
            bus.emit("agent:thinking-chunk", { text: update.content.text });
          }
          break;
        case "tool_call":
          this.started(update);
          this.maybeDone(update);
          break;
        case "tool_call_update":
          if (!this.tools.has(update.toolCallId)) this.started(update);
          this.maybeDone(update);
          break;
      }
    }

    private started(update: Json): void {
      const id = String(update.toolCallId ?? "");
      const title = typeof update.title === "string" && update.title ? update.title : "tool";
      const kind = TOOL_KINDS[String(update.kind)] ?? "execute";
      this.tools.set(id, { title, kind });
      const locations = Array.isArray(update.locations)
        ? (update.locations as Json[]).filter((l) => typeof l?.path === "string")
          .map((l) => ({ path: l.path as string, line: typeof l.line === "number" ? l.line : null }))
        : undefined;
      const raw = (update.rawInput ?? {}) as Json;
      bus.emit("agent:tool-started", {
        title,
        name: title,
        toolCallId: id,
        kind,
        ...(TOOL_ICONS[kind] ? { icon: TOOL_ICONS[kind] } : {}),
        ...(locations?.length ? { locations } : {}),
        rawInput: update.rawInput,
        ...(typeof raw.command === "string" ? { displayDetail: `$ ${raw.command}` } : {}),
      });
    }

    private maybeDone(update: Json): void {
      if (update.status !== "completed" && update.status !== "failed") return;
      const id = String(update.toolCallId ?? "");
      const tool = this.tools.get(id);
      if (!tool) return;
      this.tools.delete(id);
      const output = toolContentText(update.content) || rawText(update.rawOutput);
      const exitCode = update.status === "failed" ? 1 : 0;
      bus.emitTransform("agent:tool-completed", { toolCallId: id, exitCode, rawOutput: output, kind: tool.kind });
      bus.emit("agent:tool-output", { tool: tool.title, output, exitCode });
    }

    /** Tools the agent never finished (a cancelled turn). */
    finishOpenTools(): void {
      for (const [id, tool] of this.tools) {
        bus.emitTransform("agent:tool-completed", { toolCallId: id, exitCode: null, rawOutput: "", kind: tool.kind });
      }
      this.tools.clear();
    }
  }

  const onSubmit = async (e: SubmitEvent) => {
    bus.emit("agent:query", { query: e.query });
    bus.emit("agent:processing-start", {});
    const current = new Turn();
    turn = current;
    try {
      const dir = cwd();
      if (session && session.cwd !== dir) {
        // A session cannot move: a new one in the new directory. The reset
        // tells shell-context to bring your recent commands along.
        session = null;
        bus.emit("agent:reset-session", { reason: "folder" });
        bus.emit("ui:info", { message: `(${name}: new session in ${dir})` });
      }
      // A jail is fixed when the process starts: another one (j, r or w
      // flipped, another project) restarts it, keeping the session.
      const wanted = jailWant(e.jail, e.readOnly);
      const jailed = wanted !== null;
      const want: Want = wanted ? { key: JSON.stringify({ ...wanted, dir }), dir, ...wanted } : plain(dir);
      if (running && running.key !== want.key) {
        carried = session;
        stopProcess();
        const where = !wanted ? "outside the jail" : wanted.readOnly ? "in a jail, the project read-only" : "in a jail";
        bus.emit("ui:info", { message: `(${name}: restarting ${where})` });
      }
      if (!session) await Promise.race([openSession(dir, want), current.failed]);
      const ctxText = String(call("query-context:build", e) ?? "").trim();
      // What the session was told about a jail, when that changed.
      let jailText = "";
      if (jailed && session!.told !== want.key) jailText = jailNote(want);
      else if (!jailed && session!.told !== undefined && session!.told !== "plain") {
        jailText = "You no longer run in a jail: what was said about one before no longer applies.";
      }
      if (jailText) session!.told = jailed ? want.key : "plain";
      const text = [jailText && `<agent-sh>\n${jailText}\n</agent-sh>`, ctxText, e.query].filter(Boolean).join("\n\n");
      const result = await Promise.race([
        peer!.request("session/prompt", { sessionId: session!.id, prompt: [{ type: "text", text }] }),
        current.failed,
      ]);
      current.finishOpenTools();
      const reason = result?.stopReason;
      if (reason === "refusal") bus.emit("agent:error", { message: `${name} refused to answer.` });
      else if (reason === "max_tokens" || reason === "max_turn_requests") {
        bus.emit("ui:info", { message: `(${name} stopped: ${reason === "max_tokens" ? "output token limit" : "turn limit"})` });
      }
      bus.emitTransform("agent:response-done", { response: current.text });
    } catch (err) {
      current.finishOpenTools();
      bus.emit("agent:error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (turn === current) turn = null;
      // Protected paths the turn made are moved away, refused hosts named.
      const note = running?.jail?.check().note;
      if (note) bus.emit("ui:info", { message: note });
      bus.emit("agent:processing-done", {});
    }
  };

  const onCancel = () => {
    if (!turn || !session || !peer) return;
    turn.cancelled = true;
    peer.notify("session/cancel", { sessionId: session.id });
  };

  // The next query opens a new session; the process stays up.
  const onReset = () => { session = null; };

  const onSwitchModel = ({ id, provider }: { id: string; provider?: string }) => {
    if (provider && provider !== name) {
      bus.emit("ui:error", { message: `${name} cannot use ${provider} models (${id}).` });
      return;
    }
    if (!session) {
      // Applied when the next session opens.
      wantedModel = id;
      emitIdentity();
      bus.emit("config:changed", {});
      return;
    }
    applyModel(id).then(
      () => {
        emitIdentity();
        bus.emit("config:changed", {});
      },
      (err: unknown) => bus.emit("ui:error", {
        message: `${name}: cannot switch to ${id}: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
  };

  const onListModels = (payload: { models: unknown[]; active: unknown }) => {
    const model = currentModel();
    return {
      ...payload,
      models: modelCache.slice(),
      active: model ? { id: model, provider: name } : null,
    };
  };

  const wireListeners = () => {
    bus.on("agent:submit", onSubmit as any);
    bus.on("agent:cancel-request", onCancel);
    bus.on("agent:reset-session", onReset);
    bus.on("config:switch-model" as any, onSwitchModel as any);
    bus.onPipe("config:get-models" as any, onListModels as any);
    listeners.push(
      { event: "agent:submit", fn: onSubmit },
      { event: "agent:cancel-request", fn: onCancel },
      { event: "agent:reset-session", fn: onReset },
      { event: "config:switch-model", fn: onSwitchModel },
      { event: "config:get-models", fn: onListModels, pipe: true },
    );
  };

  const unwireListeners = () => {
    for (const { event, fn, pipe } of listeners) {
      if (pipe) bus.offPipe(event as any, fn as any);
      else bus.off(event as any, fn as any);
    }
    listeners.length = 0;
  };

  bus.emit("agent:register-backend", {
    name,
    // The agent's own tools decide what runs; a jail holds the whole
    // process, and read-only is that jail with the project read-only.
    capabilities: {
      get jail() { return jailAvailable(); },
      get readOnly() { return jailAvailable(); },
    },
    models: () => modelCache.slice(),
    start: async () => {
      wireListeners();
      try {
        await openSession(cwd());
      } catch (err) {
        // Stay the active backend: the next query tries again, and
        // /backend switches away. Throwing here would stop agent-sh's start.
        bus.emit("ui:error", { message: err instanceof Error ? err.message : String(err) });
        emitIdentity();
      }
    },
    kill: () => {
      onCancel();
      unwireListeners();
      disconnect();
    },
  } as any);
}

export default function activate(ctx: ExtensionContext): void {
  const settings = ctx.getExtensionSettings<BridgeSettings>("acp", {});
  for (const agent of configuredAgents(settings)) registerAgent(ctx, agent.name, agent.command, agent.env);
}
