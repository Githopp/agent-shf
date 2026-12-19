/**
 * Claude Code bridge — runs the installed `claude` program as agent-sh's
 * backend: one process per query (`claude -p`), spoken to in JSON lines over
 * its stdin and stdout (`--input-format/--output-format stream-json`). Pure
 * protocol translator between Claude Code's messages and agent-sh's bus, plus
 * the per-query restrictions agent modes ask for, as `claude` flags:
 *  - readOnly: only Read/Glob/Grep, and Bash rewritten to run inside the
 *    host's bubblewrap read-only sandbox (no bwrap → no Bash at all), by the
 *    PreToolUse hook restrict-hook.js
 *  - terminalOnly: no built-in tools; answers come from <shell_events>
 *  - systemPrompt: appended to (or replacing) Claude Code's system prompt
 *  - jail: the Claude Code process itself starts in agent-sh's jail (files
 *    change only in the project; web on or off), through the host's
 *    `sandbox:jail-spawn`. Each query is a process of its own, so a change
 *    of jail takes effect on the next one.
 * Restricted runs also load no filesystem settings, plugins or MCP servers,
 * so nothing outside this list can hand the model a write path.
 *
 * suggest_command comes from suggest-command-mcp.js, a small MCP server
 * `claude` starts (--mcp-config); agent-sh sees the tool call in Claude
 * Code's output and stages the command at your shell prompt.
 *
 * No npm packages: the bridge, its MCP server and its hook are plain Node, so
 * the Claude Code you run is the one your system installs, and nothing here
 * needs updating when it moves on.
 *
 * Requires Claude Code CLI authentication (claude login) or ANTHROPIC_API_KEY.
 *
 * Settings (~/.agent-sh/settings.json, all optional):
 *   "claude-code": {
 *     "model": "opus",                       // default model (CLI default if unset)
 *     "models": ["opus", "sonnet", "haiku"], // what /model offers
 *     "executable": "/run/current-system/sw/bin/claude" // default: `claude` on PATH
 *   }
 */
import type { ExtensionContext } from "agent-sh/types";
import type { DiffResult } from "agent-sh/utils/diff";
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUGGEST_TOOL = "mcp__agent-sh__suggest_command";
const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];
const DEFAULT_MODELS = ["opus", "sonnet", "haiku"];
const SUGGEST_SERVER = fileURLToPath(new URL("./suggest-command-mcp.js", import.meta.url));
const RESTRICT_HOOK = fileURLToPath(new URL("./restrict-hook.js", import.meta.url));
/** After its answer, how long `claude` may take to leave before it is stopped. */
const EXIT_GRACE_MS = 10_000;
/** After an interrupt, how long it may take to end the turn before it is stopped. */
const INTERRUPT_GRACE_MS = 5_000;

interface BridgeSettings extends Record<string, unknown> {
  model?: string;
  models?: string[];
  executable?: string;
}

interface SubmitEvent {
  query: string;
  readOnly?: boolean;
  terminalOnly?: boolean;
  jail?: boolean | object;
  systemPrompt?: { text: string; mode: "append" | "replace" };
}

/** What the host's `sandbox:jail-spawn` gives back (see agent-sh's jail-harness.ts). */
interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  done(): { moved: string[]; denied: string[]; note: string };
}

/**
 * The installed `claude` program: the setting, else `claude` on PATH as a
 * full path (a bare name may not be on the jail's PATH). Null when there is
 * none.
 */
export function claudeProgram(configured: unknown): string | null {
  if (typeof configured === "string" && configured) return configured;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "claude");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

/** POSIX single-quote one argument. */
function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_\/.,:=+@%-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * One query's `claude` process: its messages handed on one line at a time,
 * the turn ended (an interrupt, or stdin closed once the answer is in), and
 * the way it ended.
 */
class ClaudeRun {
  interrupted = false;
  /** The result message arrived: the turn is over. */
  answered = false;
  /** Background tasks still running: a result does not end the turn while any runs. */
  private backgroundTasks = 0;
  private stderr = "";
  private buffer = "";
  private nextRequest = 1;
  /** Resolves when the process has gone, with how. */
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;

  constructor(readonly proc: ChildProcess, private readonly onMessage: (message: any) => void) {
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => this.feed(chunk));
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4000); });
    proc.stdin!.on("error", () => { /* reported by its exit */ });
    this.closed = new Promise((done) => {
      proc.once("error", (error) => done({ code: null, signal: null, error }));
      proc.once("close", (code, signal) => done({ code, signal }));
    });
  }

  /** The last lines it wrote to stderr. */
  stderrTail(): string {
    return this.stderr.trim().split("\n").slice(-6).join("\n");
  }

  /** Records end at LF only (U+2028 may sit inside a JSON string). */
  private feed(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.type === "control_request") {
        // Nothing here asks agent-sh (no permission prompt tool, no hooks or
        // MCP servers in this process): whatever it is, it is refused rather
        // than left waiting.
        this.send({
          type: "control_response",
          response: { subtype: "error", request_id: message.request_id, error: "agent-sh does not answer this request" },
        });
        continue;
      }
      if (message?.type === "control_response") continue;
      if (message?.type === "system" && message.subtype === "background_tasks_changed") {
        // The background tasks still running ([] once all are done).
        this.backgroundTasks = Array.isArray(message.tasks) ? message.tasks.length : 0;
      }
      if (message?.type === "result") {
        // A result while a background task runs ends only the main turn: the
        // task's finish starts a new turn on this same process, so stdin
        // stays open (Ctrl-C can still interrupt) and no exit timer starts.
        // The turn ends at the first result with no task running.
        if (this.backgroundTasks === 0) {
          this.answered = true;
          this.endInput();
        }
      }
      this.onMessage(message);
    }
  }

  send(record: Record<string, unknown>): void {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    try {
      this.proc.stdin!.write(JSON.stringify(record) + "\n");
    } catch { /* reported by its exit */ }
  }

  /** The user's message: the turn starts. */
  prompt(text: string): void {
    this.send({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" });
  }

  /** Nothing more to say: it leaves once its turn is over. Stopped if it
   *  has not after a while. */
  endInput(): void {
    try { this.proc.stdin!.end(); } catch { /* gone already */ }
    this.stopAfter(EXIT_GRACE_MS);
  }

  /** Stop the turn: it ends it with a result of its own, then leaves. */
  interrupt(): void {
    if (this.interrupted || this.answered) return;
    this.interrupted = true;
    this.send({ type: "control_request", request_id: `agent-sh-${this.nextRequest++}`, request: { subtype: "interrupt" } });
    this.stopAfter(INTERRUPT_GRACE_MS);
  }

  private stopAfter(ms: number): void {
    const timer = setTimeout(() => {
      if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGTERM");
    }, ms);
    timer.unref();
    void this.closed.then(() => clearTimeout(timer));
  }
}

// ── Extension entry point ─────────────────────────────────────────
export default function activate(ctx: ExtensionContext): void {
  const { bus, call } = ctx;
  const settings = ctx.getExtensionSettings<BridgeSettings>("claude-code", {});
  const models = Array.isArray(settings.models) && settings.models.length > 0
    ? settings.models.filter((m): m is string => typeof m === "string")
    : DEFAULT_MODELS;
  let model: string | undefined = typeof settings.model === "string" && settings.model ? settings.model : undefined;

  // PTY-tracked cwd from shell-context; falls back when no PTY frontend.
  const cwd = (): string => {
    const v = call("cwd");
    return typeof v === "string" && v ? v : process.cwd();
  };

  /** The host's bubblewrap argv for one command, or null when unavailable
   *  (older hosts don't define the handler at all). */
  const readOnlyArgv = (command: string): string[] | null => {
    try {
      const argv = call("sandbox:read-only-argv", command, cwd());
      return Array.isArray(argv) && argv.length > 0 ? argv as string[] : null;
    } catch {
      return null;
    }
  };

  /** The read-only sandbox around one Bash command, as the hook builds it:
   *  the argv before the command and after it (null: no sandbox here). */
  const readOnlySandbox = (): { before: string[]; after: string[] } | null => {
    const marker = "__agent_sh_bash_command__";
    const argv = readOnlyArgv(marker);
    const at = argv ? argv.indexOf(marker) : -1;
    return argv && at >= 0 ? { before: argv.slice(0, at), after: argv.slice(at + 1) } : null;
  };

  /** Whether the host can build a jail here (older hosts cannot). */
  const jailAvailable = (): boolean => {
    try {
      return (call("sandbox:jail-status") as { available?: boolean } | null)?.available === true;
    } catch {
      return false;
    }
  };

  /** What the agent is told about its jail, and whether its web is on
   *  (null: the host cannot build one). */
  const jailInfo = (e: SubmitEvent): { text: string; web: boolean } | null => {
    try {
      const info = call("sandbox:jail-instructions", {
        cwd: cwd(), jail: e.jail, harness: "claude-code", shell: "Bash", suggest: "suggest_command",
      }) as { text?: unknown; web?: unknown } | null;
      return info && typeof info.text === "string" ? { text: info.text, web: info.web === true } : null;
    } catch {
      return null;
    }
  };

  /** A write's diff from the host (an older host without `diff:compute`
   *  leaves it out: the write shows without its diff body). */
  const hostDiff = (oldText: string | null, newText: string): DiffResult | null => {
    try {
      const diff = call("diff:compute", oldText, newText) as DiffResult | null;
      return diff && !diff.isIdentical ? diff : null;
    } catch {
      return null;
    }
  };

  let active: ClaudeRun | null = null;
  let sessionId: string | null = null;
  /** Your prompts in this session, and where the conversation stood before
   *  each: the session then, and its last chain entry (null: a fresh session).
   *  Going back forks, so an older turn's entry stays in its own session. */
  let turns: Array<{ id: string; text: string; session: string | null; before: string | null }> = [];
  /** The last chain entry seen (an assistant message or a tool result). */
  let lastEntry: string | null = null;
  /** Set by going back: the next query resumes the session up to here, as a fork. */
  let resumeAt: string | null = null;
  const listeners: Array<{ event: string; fn: Function; pipe?: boolean }> = [];

  const emitIdentity = () => {
    // provider matches the one config:get-models lists, so a mode that
    // switches to a listed model sees the switch confirmed.
    bus.emit("agent:info", {
      name: "claude-code", version: "1.0", provider: "claude-code", ...(model ? { model } : {}),
    } as any);
  };

  // ── Tool display helpers ────────────────────────────────────────

  /** Map Claude Code tool names to agent-sh display kinds. */
  function toolKind(name: string): string {
    if (name === "Read") return "read";
    if (name === "Edit") return "edit";
    if (name === "Write") return "write";
    if (name === "Glob" || name === "Grep") return "search";
    if (name === "Bash") return "execute";
    return "execute";
  }

  /** Map Claude Code tool names to agent-sh display icons. */
  function toolIcon(name: string): string | undefined {
    if (name === "Read") return "◆";
    if (name === "Edit") return "✎";
    if (name === "Write") return "✎";
    if (name === "Glob" || name === "Grep") return "⌕";
    if (name === SUGGEST_TOOL) return "⏎";
    return undefined;
  }

  /** Extract file locations from tool input args. */
  function toolLocations(input: Record<string, unknown>): { path: string; line?: number | null }[] | undefined {
    const raw = input.file_path ?? input.path;
    if (typeof raw !== "string") return undefined;
    const line = (input.line_number ?? input.line ?? input.offset) as number | undefined;
    return [{ path: raw, line: line ?? null }];
  }

  /** Format a compact display string for a tool call. */
  function formatToolCall(name: string, input: Record<string, unknown>): string {
    const str = (v: unknown) => typeof v === "string" ? v : "";
    if (name === "Bash") return `$ ${str(input.command)}`;
    if (name === SUGGEST_TOOL) return str(input.command) || "(clear suggestion)";
    if (name === "Read" || name === "Edit" || name === "Write") return str(input.file_path ?? input.path);
    if (name === "Grep" || name === "Glob") return `${str(input.pattern)} ${str(input.path)}`.trim();
    return name;
  }

  // ── Per-run flags ───────────────────────────────────────────────

  /** `claude` flags for one query, from the mode flags agent-sh passed
   *  along, and the jail it runs in (null: none). */
  function runArgs(e: SubmitEvent): { args: string[]; jailed: boolean } {
    const restricted = e.readOnly === true || e.terminalOnly === true;
    const sandbox = e.readOnly === true && e.terminalOnly !== true ? readOnlySandbox() : null;
    const bashSandboxed = sandbox !== null;

    const modeText = e.terminalOnly
      ? "# Terminal-only mode\nThis run has no tools for reading files or running commands. Answer from the " +
        "user's terminal history (the <shell_events> block: commands they ran and their output) and this " +
        "conversation. If that is not enough, say what is missing and which command would show it. When the " +
        "user should run a command, explain it and call suggest_command with it."
      : e.readOnly
        ? "# Read-only mode\nThis run has no write access. Do not attempt to modify files, configuration, " +
          "packages, services, or git state. " +
          (bashSandboxed
            ? "Bash runs in an OS read-only filesystem sandbox: inspect logs and state freely, but writes outside a private /tmp fail. "
            : "Bash is unavailable because no OS read-only sandbox (bubblewrap) could be started; use Read, Glob and Grep. ") +
          "When the user's goal requires a change, explain briefly and call suggest_command with one command; " +
          "it is placed at their shell prompt for them to review and run."
        : "";

    const hostText = "You are running inside agent-sh, a terminal wrapper. Recent shell activity arrives in " +
      "<shell_events>. To hand the user a command to run, call suggest_command.";
    // agent-sh sends jail only for a run that is not restricted.
    const jailed = !restricted && e.jail !== undefined && e.jail !== false;
    const jail = jailed ? jailInfo(e) : null;
    if (jailed && jail === null) throw new Error("jail: this agent-sh cannot build one here");
    const jailInstructions = jail?.text ?? null;

    const systemPrompt = e.systemPrompt?.mode === "replace"
      ? `--system-prompt=${[e.systemPrompt.text, modeText, jailInstructions ?? ""].filter(Boolean).join("\n\n")}`
      : `--append-system-prompt=${[hostText, modeText, jailInstructions ?? "", e.systemPrompt?.text ?? ""].filter((s) => s.trim()).join("\n\n")}`;

    const mcpConfig = { mcpServers: { "agent-sh": { type: "stdio", command: process.execPath, args: [SUGGEST_SERVER] } } };
    const base = [
      "-p",
      "--output-format=stream-json",
      "--verbose",
      "--input-format=stream-json",
      "--include-partial-messages",
      systemPrompt,
      "--mcp-config", JSON.stringify(mcpConfig),
      ...(model ? [`--model=${model}`] : []),
      ...(sessionId ? [`--resume=${sessionId}`] : []),
      ...(sessionId && resumeAt ? [`--resume-session-at=${resumeAt}`, "--fork-session"] : []),
    ];

    if (jail) {
      // The jail is the boundary: nothing in it asks first (there is no one
      // to ask). With web off the web tools go too; WebSearch would run on
      // Anthropic's side, out of the jail's reach.
      return {
        args: [
          ...base,
          "--permission-mode=bypassPermissions",
          "--allow-dangerously-skip-permissions",
          ...(jail.web ? [] : ["--disallowedTools=WebSearch,WebFetch"]),
        ],
        jailed: true,
      };
    }

    if (!restricted) {
      return {
        args: [
          ...base,
          `--allowedTools=${["Read", "Edit", "Write", "Bash", "Glob", "Grep", SUGGEST_TOOL].join(",")}`,
          "--permission-mode=acceptEdits",
        ],
        jailed: false,
      };
    }

    const builtins = e.terminalOnly ? [] : [...READ_ONLY_TOOLS, ...(bashSandboxed ? ["Bash"] : [])];
    const allowed = [...builtins, SUGGEST_TOOL];
    // Every tool call passes through restrict-hook.js, whatever the
    // permission rules say: Bash is re-pointed into bubblewrap, anything off
    // the list is refused.
    const run = { mode: e.terminalOnly ? "terminal-only" : "read-only", allowed, sandbox };
    const hook = [process.execPath, RESTRICT_HOOK].map(shellQuote).join(" ") +
      " " + Buffer.from(JSON.stringify(run)).toString("base64");
    const hookSettings = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hook }] }] } };
    return {
      args: [
        ...base,
        `--tools=${builtins.join(",")}`,
        `--allowedTools=${allowed.join(",")}`,
        "--permission-mode=dontAsk",
        // No user/project settings, plugins or extra MCP servers: none of
        // them can add a tool behind the allowlist's back. The hook comes in
        // with --settings, which still applies.
        "--setting-sources=",
        "--strict-mcp-config",
        `--settings=${JSON.stringify(hookSettings)}`,
      ],
      jailed: false,
    };
  }

  /** `claude` started for one query, in the host's jail when `e` asks for
   *  one; `jail` gives what the jail said once it is over. */
  function startClaude(e: SubmitEvent, onMessage: (message: any) => void): { run: ClaudeRun; jail: JailSpawn | null } {
    const program = claudeProgram(settings.executable);
    if (!program) throw new Error('no `claude` program found on PATH (set "claude-code": { "executable": … } in settings)');
    const { args, jailed } = runArgs(e);
    const where = cwd();
    let file = program;
    let spawnArgs = args;
    let env: NodeJS.ProcessEnv = process.env;
    let jail: JailSpawn | null = null;
    if (jailed) {
      // The MCP server runs in the jail too: Node and this folder, readable there.
      const made = call("sandbox:jail-spawn", {
        argv: [program, ...args], cwd: where, env: process.env, harness: "claude-code", jail: e.jail,
        support: [dirname(SUGGEST_SERVER), dirname(process.execPath)],
      }) as JailSpawn | { error: string } | null | undefined;
      if (!made || "error" in made) {
        throw new Error(`jail: ${made && "error" in made ? made.error : "this agent-sh cannot build one"}`);
      }
      jail = made;
      file = made.file;
      spawnArgs = made.args;
      env = made.env;
    }
    const proc = spawn(file, spawnArgs, { cwd: where, env, stdio: ["pipe", "pipe", "pipe"] });
    // agent-sh leaving takes it along.
    const stopWithUs = () => { if (proc.exitCode === null) proc.kill(); };
    process.once("exit", stopWithUs);
    proc.once("close", () => process.off("exit", stopWithUs));
    return { run: new ClaudeRun(proc, onMessage), jail };
  }

  const wireListeners = () => {
    const onSubmit = async (e: SubmitEvent) => {
      const userQuery = e.query;
      bus.emit("agent:query", { query: userQuery });
      bus.emit("agent:processing-start", {});

      let fullResponseText = "";
      let streamed = false;
      /** The result message, once it came. */
      let result: any = null;
      /** Track in-flight tool calls so we can emit tool-completed when results arrive. */
      const pendingTools = new Map<string, { name: string; kind: string; input?: Record<string, unknown> }>();
      /** Tool input JSON being streamed via input_json_delta events. */
      const inputBuffers = new Map<number, string>();
      /** Tool metadata per content block index (for correlating deltas). */
      const blockMeta = new Map<number, { name: string; id: string }>();
      /** Pre-edit file snapshots for diff display (Edit/Write tools). */
      const fileSnapshots = new Map<string, string | null>();
      /** Messages are handled one at a time, in order (a tool result reads
       *  the file it changed before the next message goes on). */
      let handling: Promise<void> = Promise.resolve();

      // Splice per-query context (e.g. <shell_events>) into the prompt —
      // stream-json has no other channel for it. Mirrors pi-bridge.
      const ctxText = String(call("query-context:build") ?? "").trim();
      const finalPrompt = ctxText ? `${ctxText}\n\n${userQuery}` : userQuery;

      const toolStarted = (name: string, id: string, input: Record<string, unknown>) => {
        const kind = toolKind(name);
        bus.emit("agent:tool-started", {
          title: name,
          name,
          toolCallId: id,
          kind,
          icon: toolIcon(name),
          locations: toolLocations(input),
          rawInput: input,
          displayDetail: formatToolCall(name, input),
        });
        pendingTools.set(id, { name, kind, input });

        // Snapshot file content before Edit/Write modifies it
        if ((name === "Edit" || name === "Write") && typeof input.file_path === "string") {
          const absPath = resolve(cwd(), input.file_path);
          readFile(absPath, "utf-8")
            .then(content => fileSnapshots.set(id, content))
            .catch(() => fileSnapshots.set(id, null)); // file doesn't exist yet
        }
      };

      const handle = async (message: any): Promise<void> => {
        const uuid = message.uuid;
        // Main chain only (parent_tool_use_id null or absent): a subagent's
        // entry must not become the point going back resumes at.
        if ((message.type === "assistant" || message.type === "user") && typeof uuid === "string" && message.parent_tool_use_id == null) lastEntry = uuid;
        switch (message.type) {
          case "system": {
            // The session this run writes to (a new one when it forks).
            if (message.subtype === "init" && typeof message.session_id === "string" && message.session_id) {
              sessionId = message.session_id;
            }
            break;
          }

          case "stream_event": {
            streamed = true;
            const event = message.event ?? {};
            if (event.type === "content_block_start") {
              const cb = event.content_block;
              if (cb?.type === "tool_use") {
                blockMeta.set(event.index, { name: cb.name, id: cb.id });
                inputBuffers.set(event.index, "");
              }
            } else if (event.type === "content_block_delta") {
              const delta = event.delta;
              if (delta?.type === "text_delta" && delta.text) {
                bus.emitTransform("agent:response-chunk", {
                  blocks: [{ type: "text" as const, text: delta.text }],
                });
                fullResponseText += delta.text;
              } else if (delta?.type === "thinking_delta" && delta.thinking) {
                bus.emit("agent:thinking-chunk", { text: delta.thinking });
              } else if (delta?.type === "input_json_delta" && delta.partial_json != null) {
                // Accumulate tool input JSON as it streams in
                const buf = inputBuffers.get(event.index) ?? "";
                inputBuffers.set(event.index, buf + delta.partial_json);
              }
            } else if (event.type === "content_block_stop") {
              const meta = blockMeta.get(event.index);
              const inputJson = inputBuffers.get(event.index);
              if (meta && inputJson != null) {
                blockMeta.delete(event.index);
                inputBuffers.delete(event.index);
                let input: Record<string, unknown> = {};
                try { input = JSON.parse(inputJson || "{}"); } catch {}
                toolStarted(meta.name, meta.id, input);
              }
            }
            break;
          }

          case "assistant": {
            // A subagent's message (parent_tool_use_id set) is not the
            // answer's: only the main chain's text and tool calls show.
            if (message.parent_tool_use_id != null) break;
            const content = Array.isArray(message.message?.content) ? message.message.content : [];
            for (const b of content) {
              if (b.type === "text" && b.text && !streamed) {
                bus.emitTransform("agent:response-chunk", {
                  blocks: [{ type: "text" as const, text: b.text }],
                });
                fullResponseText += b.text;
              } else if (b.type === "tool_use" && !streamed) {
                // Non-streamed fallback: emit tool-started from full message
                toolStarted(b.name, b.id, (b.input ?? {}) as Record<string, unknown>);
              }
            }
            break;
          }

          case "user": {
            // Tool results come back as user messages with tool_result content blocks
            const content = Array.isArray(message.message?.content) ? message.message.content : [];
            for (const block of content) {
              if (block.type !== "tool_result") continue;
              const toolUseId = block.tool_use_id as string;
              const pending = pendingTools.get(toolUseId);
              if (!pending) continue;
              pendingTools.delete(toolUseId);

              const isError = !!block.is_error;
              const output = typeof block.content === "string"
                ? block.content
                : Array.isArray(block.content)
                  ? block.content.map((c: any) => c.text ?? JSON.stringify(c)).join("\n")
                  : "";

              // suggest_command: the command goes to the shell prompt.
              if (pending.name === SUGGEST_TOOL && !isError) {
                const command = String(pending.input?.command ?? "").trim().replace(/\n/g, " ");
                bus.emit("shell:queue-command" as any, { command });
              }

              // Compute diff for Edit/Write tools
              let resultDisplay: { summary?: string; body?: { kind: "diff"; diff: DiffResult; filePath: string } } | undefined;
              if (!isError && (pending.name === "Edit" || pending.name === "Write")) {
                const oldContent = fileSnapshots.get(toolUseId);
                fileSnapshots.delete(toolUseId);
                const filePath = pending.input?.file_path as string | undefined;
                if (filePath) {
                  const absPath = resolve(cwd(), filePath);
                  try {
                    const newContent = await readFile(absPath, "utf-8");
                    const diff = hostDiff(oldContent ?? null, newContent);
                    if (diff) {
                      const summary = diff.isNewFile
                        ? `+${diff.added}`
                        : `+${diff.added} -${diff.removed}`;
                      resultDisplay = {
                        summary,
                        body: { kind: "diff", diff, filePath: absPath },
                      };
                    }
                  } catch { /* file may not exist after failed edit */ }
                }
              } else {
                fileSnapshots.delete(toolUseId);
              }

              const exitCode = isError ? 1 : 0;
              bus.emitTransform("agent:tool-completed", {
                toolCallId: toolUseId,
                exitCode,
                rawOutput: output,
                kind: pending.kind,
                resultDisplay,
              });
              bus.emit("agent:tool-output", {
                tool: pending.name,
                output,
                exitCode,
              });
            }
            break;
          }

          case "result": {
            result = message;
            const sid = message.session_id;
            if (typeof sid === "string" && sid) sessionId = sid;
            break;
          }
        }
      };

      let jail: JailSpawn | null = null;
      try {
        const started = startClaude(e, (message) => {
          handling = handling.then(() => handle(message)).catch(() => {});
        });
        const run = started.run;
        jail = started.jail;
        active = run;
        turns.push({ id: `${Date.now().toString(36)}-${turns.length}`, text: userQuery, session: sessionId, before: resumeAt ?? lastEntry });
        resumeAt = null;
        run.prompt(finalPrompt);

        const ended = await run.closed;
        await handling;

        // Emit completion for any tools still pending (edge case: interrupted query)
        for (const [id, pending] of pendingTools) {
          bus.emitTransform("agent:tool-completed", {
            toolCallId: id,
            exitCode: 0,
            rawOutput: "",
            kind: pending.kind,
          });
        }

        if (ended.error) {
          throw new Error(`claude-code: cannot start ${claudeProgram(settings.executable)}: ${ended.error.message}`);
        }
        if (!run.interrupted) {
          if (!result) {
            const tail = run.stderrTail();
            throw new Error(`claude-code stopped (${ended.signal ?? `exit code ${ended.code}`})${tail ? `:\n${tail}` : ""}`);
          }
          // An error it answered with (an API or login error, a turn limit):
          // said, unless its text already was.
          if (result.is_error && !fullResponseText.trim()) {
            const said = typeof result.result === "string" && result.result.trim()
              ? result.result.trim()
              : Array.isArray(result.errors) && result.errors.length > 0
                ? result.errors.join("\n")
                : String(result.subtype ?? "error");
            throw new Error(`claude-code: ${said}`);
          }
        }

        bus.emitTransform("agent:response-done", {
          response: fullResponseText,
        });
      } catch (err) {
        bus.emit("agent:error", {
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        active = null;
        // What the jail moved away or refused, after the answer.
        const note = jail?.done().note;
        if (note) bus.emit("ui:info", { message: note });
        bus.emit("agent:processing-done", {});
      }
    };

    const onCancel = () => { active?.interrupt(); };
    const onReset = () => {
      sessionId = null;
      turns = [];
      lastEntry = null;
      resumeAt = null;
    };

    // Esc on an empty agent prompt: your prompts, and going back to just
    // before one — the next query resumes a fork of the session there.
    const onGetPrompts = (acc: { prompts: Array<{ id: string; text: string }> }) =>
      active ? acc : { ...acc, prompts: turns.map(({ id, text }) => ({ id, text })) };
    const onRewind = ({ id }: { id: string }) => {
      if (active) {
        bus.emit("ui:error", { message: "claude-code: cannot go back while it is answering." });
        return;
      }
      const at = turns.findIndex((turn) => turn.id === id);
      if (at < 0) return;
      const { session, before } = turns[at]!;
      if (!session || !before) {
        onReset();
        return;
      }
      turns = turns.slice(0, at);
      sessionId = session;
      lastEntry = before;
      resumeAt = before;
    };

    // Claude Code takes aliases (opus, sonnet, haiku) and full model ids, so
    // any id is accepted; the CLI reports an unknown one on the next query.
    const onSwitchModel = ({ id, provider, persist }: { id: string; provider?: string; persist?: boolean }) => {
      if (provider && provider !== "claude-code" && provider !== "anthropic") {
        bus.emit("ui:error", { message: `claude-code cannot use ${provider} models (${id}).` });
        return;
      }
      model = id;
      emitIdentity();
      if (persist !== false) {
        bus.emit("ui:info", {
          message: `Model: claude-code: ${id} (this session; set "claude-code": { "model": "${id}" } in settings.json for the default)`,
        });
      }
      bus.emit("config:changed", {});
    };

    const onListModels = (payload: { models: unknown[]; active: unknown }) => ({
      ...payload,
      models: [...new Set([...models, ...(model ? [model] : [])])].map((id) => ({ id, provider: "claude-code" })),
      active: model ? { id: model, provider: "claude-code" } : null,
    });

    bus.on("agent:submit", onSubmit as any);
    bus.on("agent:cancel-request", onCancel);
    bus.on("agent:reset-session", onReset);
    bus.on("agent:rewind" as any, onRewind as any);
    bus.on("config:switch-model" as any, onSwitchModel as any);
    bus.onPipe("config:get-models" as any, onListModels as any);
    bus.onPipe("agent:get-prompts" as any, onGetPrompts as any);
    listeners.push(
      { event: "agent:submit", fn: onSubmit },
      { event: "agent:cancel-request", fn: onCancel },
      { event: "agent:reset-session", fn: onReset },
      { event: "agent:rewind", fn: onRewind },
      { event: "agent:get-prompts", fn: onGetPrompts, pipe: true },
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

  // ── Register as backend ───────────────────────────────────────
  bus.emit("agent:register-backend", {
    name: "claude-code",
    // Enforced by runArgs(): tool allowlist + PreToolUse hook + bwrap;
    // jail: the whole process in the host's jail, where one can be built.
    capabilities: {
      readOnly: true, terminalOnly: true, systemPrompt: true,
      get jail() { return jailAvailable(); },
    },
    // What /model offers, also before claude-code was first activated.
    models: () => models.map((id) => ({ id, provider: "claude-code" })),
    start: async () => {
      wireListeners();
      emitIdentity();
    },
    kill: () => {
      active?.interrupt();
      unwireListeners();
    },
  } as any);
}
