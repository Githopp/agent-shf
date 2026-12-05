/**
 * Claude Code bridge — runs Claude Code Agent SDK in-process as agent-sh's backend.
 *
 * Pure protocol translator between the SDK's event stream and agent-sh's bus,
 * plus the per-query restrictions agent modes ask for:
 *  - readOnly: only Read/Glob/Grep, and Bash rewritten to run inside the
 *    host's bubblewrap read-only sandbox (no bwrap → no Bash at all)
 *  - terminalOnly: no built-in tools; answers come from <shell_events>
 *  - systemPrompt: appended to (or replacing) Claude Code's system prompt
 *  - jail: the Claude Code process itself starts in agent-sh's jail (files
 *    change only in the project; web on or off), through the host's
 *    `sandbox:jail-spawn`. Each query is a process of its own, so a change
 *    of jail takes effect on the next one.
 * Restricted runs also load no filesystem settings, plugins or MCP servers,
 * so nothing outside this list can hand the model a write path.
 *
 * Requires Claude Code CLI authentication (claude login) or ANTHROPIC_API_KEY.
 *
 * Settings (~/.agent-sh/settings.json, all optional):
 *   "claude-code": {
 *     "model": "opus",                       // default model (CLI default if unset)
 *     "models": ["opus", "sonnet", "haiku"], // what /model offers
 *     "executable": "/run/current-system/sw/bin/claude" // default: the SDK's bundled CLI, else `claude` on PATH
 *   }
 */
import { createSdkMcpServer, query, tool, type Query, type SpawnOptions, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import type { ExtensionContext } from "agent-sh/types";
import { computeDiff, type DiffResult } from "agent-sh/utils/diff";

const SUGGEST_TOOL = "mcp__agent-sh__suggest_command";
const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];
const DEFAULT_MODELS = ["opus", "sonnet", "haiku"];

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
 * The Claude Code CLI to run. The SDK ships it as a per-platform optional
 * package (~220 MB each); builds that skip optional deps (the Nix package)
 * fall back to `claude` on PATH. An explicit setting always wins.
 */
function claudeExecutable(configured: unknown): string | undefined {
  if (typeof configured === "string" && configured) return configured;
  const req = createRequire(import.meta.url);
  for (const suffix of ["", "-musl"]) {
    try {
      req.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
      return undefined; // bundled binary present: let the SDK use it
    } catch { /* not installed */ }
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "claude");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return undefined;
}

/** POSIX single-quote one argument. */
function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_\/.,:=+@%-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

// ── Extension entry point ─────────────────────────────────────────
export default function activate(ctx: ExtensionContext): void {
  const { bus, call } = ctx;
  const settings = ctx.getExtensionSettings<BridgeSettings>("claude-code", {});
  const models = Array.isArray(settings.models) && settings.models.length > 0
    ? settings.models.filter((m): m is string => typeof m === "string")
    : DEFAULT_MODELS;
  let model: string | undefined = typeof settings.model === "string" && settings.model ? settings.model : undefined;
  const executable = claudeExecutable(settings.executable);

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

  /** One jailed query's process: when it ended, and what the jail said then. */
  interface JailedRun {
    ended?: Promise<string>;
  }

  /**
   * Claude Code's process, started in the host's jail around the project.
   * Its stderr is kept for the message when it fails; what the jail moved
   * away or refused is said after the answer (run.ended).
   */
  const spawnJailed = (e: SubmitEvent, run: JailedRun) => (opts: SpawnOptions): SpawnedProcess => {
    const where = opts.cwd ?? cwd();
    const jail = call("sandbox:jail-spawn", {
      argv: [opts.command, ...opts.args], cwd: where, env: opts.env, harness: "claude-code", jail: e.jail,
    }) as JailSpawn | { error: string } | null | undefined;
    if (!jail || "error" in jail) {
      throw new Error(`jail: ${jail && "error" in jail ? jail.error : "this agent-sh cannot build one"}`);
    }
    const child = spawn(jail.file, jail.args, { cwd: where, env: jail.env, stdio: ["pipe", "pipe", "pipe"], signal: opts.signal });
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
    run.ended = new Promise((resolve) => {
      const end = (failed: string) => resolve([jail.done().note, failed].filter(Boolean).join("\n"));
      child.once("error", (err) => end(`claude-code (jail): cannot start: ${err.message}`));
      child.once("exit", (code) => end(code !== 0 && code !== null && stderr.trim() ? `claude-code (jail): ${stderr.trim()}` : ""));
    });
    return child as SpawnedProcess;
  };

  /** After a jailed query: what its jail said, once the process has ended
   *  (it closes right after the answer; a few seconds at most). */
  const reportJail = async (run: JailedRun): Promise<void> => {
    if (!run.ended) return;
    const said = await Promise.race([run.ended, new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
    if (said === null) {
      void run.ended.then((late) => { if (late) bus.emit("ui:info", { message: late }); });
    } else if (said) {
      bus.emit("ui:info", { message: said });
    }
  };

  let activeQuery: Query | null = null;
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

  // ── suggest_command: stage a command at the user's shell prompt ──

  const suggestServer = createSdkMcpServer({
    name: "agent-sh",
    version: "1.0.0",
    tools: [
      tool(
        "suggest_command",
        "Stage a shell command at the user's prompt. After this response completes, the command " +
          "appears in their shell prompt, ready to edit or run with Enter. Use it whenever the user " +
          "asks for a command, and in read-only or terminal-only mode for any change they would need " +
          "to make: explain briefly, then stage the command instead of trying to run it. " +
          "Only the most recent call matters. Call with an empty string to clear.",
        { command: z.string().describe("The shell command; multi-line commands are collapsed to one line.") },
        async ({ command }) => {
          const cmd = command.trim().replace(/\n/g, " ");
          bus.emit("shell:queue-command" as any, { command: cmd });
          return {
            content: [{
              type: "text" as const,
              text: cmd ? `Will place at the shell prompt: ${cmd}` : "Cleared pending command suggestion.",
            }],
          };
        },
      ),
    ],
  });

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

  // ── Per-run options ─────────────────────────────────────────────

  /** SDK options for one query, from the mode flags agent-sh passed along. */
  function runOptions(e: SubmitEvent, run: JailedRun): Record<string, unknown> {
    const restricted = e.readOnly === true || e.terminalOnly === true;
    const bashSandboxed = e.readOnly === true && e.terminalOnly !== true && readOnlyArgv("true") !== null;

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
      ? [e.systemPrompt.text, modeText, jailInstructions ?? ""].filter(Boolean).join("\n\n")
      : {
          type: "preset" as const,
          preset: "claude_code" as const,
          append: [hostText, modeText, jailInstructions ?? "", e.systemPrompt?.text ?? ""].filter((s) => s.trim()).join("\n\n"),
        };

    const base: Record<string, unknown> = {
      cwd: cwd(),
      systemPrompt,
      includePartialMessages: true,
      mcpServers: { "agent-sh": suggestServer },
      ...(model ? { model } : {}),
      ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
      ...(sessionId ? { resume: sessionId } : {}),
      ...(sessionId && resumeAt ? { resumeSessionAt: resumeAt, forkSession: true } : {}),
      ...(jailed ? { spawnClaudeCodeProcess: spawnJailed(e, run) } : {}),
    };

    if (jail) {
      // The jail is the boundary: nothing in it asks first (there is no one
      // to ask). With web off the web tools go too; WebSearch would run on
      // Anthropic's side, out of the jail's reach.
      return {
        ...base,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        ...(jail.web ? {} : { disallowedTools: ["WebSearch", "WebFetch"] }),
      };
    }

    if (!restricted) {
      return {
        ...base,
        allowedTools: ["Read", "Edit", "Write", "Bash", "Glob", "Grep", SUGGEST_TOOL],
        permissionMode: "acceptEdits",
      };
    }

    const builtins = e.terminalOnly ? [] : [...READ_ONLY_TOOLS, ...(bashSandboxed ? ["Bash"] : [])];
    const allowed = new Set([...builtins, SUGGEST_TOOL]);
    const deny = (reason: string) => ({
      hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason },
    });

    // Every tool call passes through here, whatever the permission rules say:
    // Bash is re-pointed into bubblewrap, anything off the list is refused.
    const guard = async (input: any) => {
      const name = String(input?.tool_name ?? "");
      if (!allowed.has(name)) {
        return deny(`${name} is not available in ${e.terminalOnly ? "terminal-only" : "read-only"} mode.`);
      }
      if (name === "Bash") {
        const toolInput = (input?.tool_input ?? {}) as Record<string, unknown>;
        const argv = typeof toolInput.command === "string" ? readOnlyArgv(toolInput.command) : null;
        if (!argv) return deny("No read-only sandbox (bubblewrap) is available, so Bash is disabled.");
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse" as const,
            permissionDecision: "allow" as const,
            updatedInput: { ...toolInput, command: argv.map(shellQuote).join(" ") },
          },
        };
      }
      return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const } };
    };

    return {
      ...base,
      tools: builtins,
      allowedTools: [...allowed],
      permissionMode: "dontAsk",
      // No user/project settings, plugins or extra MCP servers: none of them
      // can add a tool behind the allowlist's back.
      settingSources: [],
      strictMcpConfig: true,
      hooks: { PreToolUse: [{ hooks: [guard] }] },
    };
  }

  const wireListeners = () => {
    const onSubmit = async (e: SubmitEvent) => {
      const userQuery = e.query;
      bus.emit("agent:query", { query: userQuery });
      bus.emit("agent:processing-start", {});

      let fullResponseText = "";
      let streamed = false;
      /** Track in-flight tool calls so we can emit tool-completed when results arrive. */
      const pendingTools = new Map<string, { name: string; kind: string; input?: Record<string, unknown> }>();
      /** Tool input JSON being streamed via input_json_delta events. */
      const inputBuffers = new Map<number, string>();
      /** Tool metadata per content block index (for correlating deltas). */
      const blockMeta = new Map<number, { name: string; id: string }>();
      /** Pre-edit file snapshots for diff display (Edit/Write tools). */
      const fileSnapshots = new Map<string, string | null>();

      // Splice per-query context (e.g. <shell_events>) into the prompt — the
      // SDK has no other channel for it. Mirrors pi-bridge.
      const ctxText = String(call("query-context:build") ?? "").trim();
      const finalPrompt = ctxText ? `${ctxText}\n\n${userQuery}` : userQuery;

      const jailRun: JailedRun = {};
      try {
        activeQuery = query({
          prompt: finalPrompt,
          options: runOptions(e, jailRun) as any,
        });
        turns.push({ id: `${Date.now().toString(36)}-${turns.length}`, text: userQuery, session: sessionId, before: resumeAt ?? lastEntry });
        resumeAt = null;

        for await (const message of activeQuery) {
          const uuid = (message as any).uuid;
          if ((message.type === "assistant" || message.type === "user") && typeof uuid === "string") lastEntry = uuid;
          switch (message.type) {
            case "stream_event": {
              streamed = true;
              const event = message.event;
              if (event.type === "content_block_start") {
                const cb = (event as any).content_block;
                if (cb?.type === "tool_use") {
                  blockMeta.set(event.index, { name: cb.name, id: cb.id });
                  inputBuffers.set(event.index, "");
                }
              } else if (event.type === "content_block_delta") {
                const delta = (event as any).delta;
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

                  const kind = toolKind(meta.name);
                  bus.emit("agent:tool-started", {
                    title: meta.name,
                    name: meta.name,
                    toolCallId: meta.id,
                    kind,
                    icon: toolIcon(meta.name),
                    locations: toolLocations(input),
                    rawInput: input,
                    displayDetail: formatToolCall(meta.name, input),
                  });
                  pendingTools.set(meta.id, { name: meta.name, kind, input });

                  // Snapshot file content before Edit/Write modifies it
                  if ((meta.name === "Edit" || meta.name === "Write") && typeof (input as any).file_path === "string") {
                    const absPath = resolve(cwd(), (input as any).file_path);
                    readFile(absPath, "utf-8")
                      .then(content => fileSnapshots.set(meta.id, content))
                      .catch(() => fileSnapshots.set(meta.id, null)); // file doesn't exist yet
                  }
                }
              }
              break;
            }

            case "assistant": {
              const msg = message.message;
              for (const block of msg.content) {
                const b = block as any;
                if (b.type === "text" && b.text && !streamed) {
                  bus.emitTransform("agent:response-chunk", {
                    blocks: [{ type: "text" as const, text: b.text }],
                  });
                  fullResponseText += b.text;
                } else if (b.type === "tool_use" && !streamed) {
                  // Non-streamed fallback: emit tool-started from full message
                  const input = (b.input ?? {}) as Record<string, unknown>;
                  const kind = toolKind(b.name);
                  bus.emit("agent:tool-started", {
                    title: b.name,
                    name: b.name,
                    toolCallId: b.id,
                    kind,
                    icon: toolIcon(b.name),
                    locations: toolLocations(input),
                    rawInput: input,
                    displayDetail: formatToolCall(b.name, input),
                  });
                  pendingTools.set(b.id, { name: b.name, kind, input });

                  // Snapshot file content before Edit/Write modifies it
                  if ((b.name === "Edit" || b.name === "Write") && typeof (input as any).file_path === "string") {
                    const absPath = resolve(cwd(), (input as any).file_path);
                    readFile(absPath, "utf-8")
                      .then(content => fileSnapshots.set(b.id, content))
                      .catch(() => fileSnapshots.set(b.id, null));
                  }
                }
              }
              break;
            }

            case "user": {
              // Tool results come back as user messages with tool_result content blocks
              const msg = message.message as any;
              if (msg?.content && Array.isArray(msg.content)) {
                for (const block of msg.content) {
                  if (block.type === "tool_result") {
                    const toolUseId = block.tool_use_id as string;
                    const pending = pendingTools.get(toolUseId);
                    if (!pending) continue;
                    pendingTools.delete(toolUseId);

                    const isError = !!block.is_error;
                    const content = typeof block.content === "string"
                      ? block.content
                      : Array.isArray(block.content)
                        ? block.content.map((c: any) => c.text ?? JSON.stringify(c)).join("\n")
                        : "";

                    // Compute diff for Edit/Write tools
                    let resultDisplay: { summary?: string; body?: { kind: "diff"; diff: DiffResult; filePath: string } } | undefined;
                    if (!isError && (pending.name === "Edit" || pending.name === "Write")) {
                      const oldContent = fileSnapshots.get(toolUseId);
                      fileSnapshots.delete(toolUseId);
                      const filePath = (pending.input as any)?.file_path as string | undefined;
                      if (filePath) {
                        const absPath = resolve(cwd(), filePath);
                        try {
                          const newContent = await readFile(absPath, "utf-8");
                          const diff = computeDiff(oldContent, newContent);
                          if (!diff.isIdentical) {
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
                      rawOutput: content,
                      kind: pending.kind,
                      resultDisplay,
                    });
                    bus.emit("agent:tool-output", {
                      tool: pending.name,
                      output: content,
                      exitCode,
                    });
                  }
                }
              }
              break;
            }

            case "tool_progress":
              // Tool still running — nothing to do, TUI spinner already active
              break;

            case "result": {
              const sid = (message as any).session_id;
              if (typeof sid === "string" && sid) sessionId = sid;
              break;
            }
          }
        }

        // Emit completion for any tools still pending (edge case: interrupted query)
        for (const [id, pending] of pendingTools) {
          bus.emitTransform("agent:tool-completed", {
            toolCallId: id,
            exitCode: 0,
            rawOutput: "",
            kind: pending.kind,
          });
        }

        bus.emitTransform("agent:response-done", {
          response: fullResponseText,
        });
      } catch (err) {
        bus.emit("agent:error", {
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        activeQuery = null;
        await reportJail(jailRun);
        bus.emit("agent:processing-done", {});
      }
    };

    const onCancel = () => { activeQuery?.interrupt(); };
    const onReset = () => {
      sessionId = null;
      turns = [];
      lastEntry = null;
      resumeAt = null;
    };

    // Esc on an empty agent prompt: your prompts, and going back to just
    // before one — the next query resumes a fork of the session there.
    const onGetPrompts = (acc: { prompts: Array<{ id: string; text: string }> }) =>
      activeQuery ? acc : { ...acc, prompts: turns.map(({ id, text }) => ({ id, text })) };
    const onRewind = ({ id }: { id: string }) => {
      if (activeQuery) {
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
    // Enforced by runOptions(): tool allowlist + PreToolUse guard + bwrap;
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
      activeQuery?.interrupt();
      unwireListeners();
    },
  } as any);
}
