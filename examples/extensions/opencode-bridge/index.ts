/**
 * opencode bridge — runs opencode in-process as agent-sh's backend via
 * @opencode-ai/sdk. The SDK boots an embedded HTTP server we talk to with
 * a generated client; events stream over a single global SSE channel.
 *
 * Requires opencode authenticated locally (`opencode auth login`).
 *
 * Jail (`j`): the server (`opencode serve`) starts in agent-sh's jail around
 * the session's project instead, reached through a socket the jail hands
 * out. A change of jail restarts it; the session goes on (opencode keeps it
 * on disk). Its data stays shared; its config and the programs it keeps in
 * ~/.local/share/opencode/bin stay read-only, and the packages it installs
 * are the jail's own. Read-only (`r`) is the same jail with the project
 * read-only (and the jail's `rw` folders).
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import {
  createOpencode,
  createOpencodeClient,
  type OpencodeClient,
  type Event,
  type Part,
  type ToolPart,
  type QuestionRequest,
  type QuestionInfo,
  type PermissionRequest,
} from "@opencode-ai/sdk/v2";
import type { ExtensionContext } from "agent-sh/types";
import type { InteractiveSession } from "agent-sh/agent/types";
import { computeDiff, type DiffResult } from "agent-sh/utils/diff";
import { createToolUI } from "agent-sh/utils/tool-interactive";
import { palette as p } from "agent-sh/utils/palette";

function parseUnifiedDiff(patch: string): DiffResult | null {
  if (!patch) return null;
  const hunks: DiffResult["hunks"] = [];
  let current: DiffResult["hunks"][number] | null = null;
  let oldNo = 0;
  let newNo = 0;
  let added = 0;
  let removed = 0;

  for (const raw of patch.split("\n")) {
    if (raw.startsWith("Index:") || raw.startsWith("===") || raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
    const hunkHeader = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkHeader) {
      if (current) hunks.push(current);
      current = { lines: [] };
      oldNo = parseInt(hunkHeader[1]!, 10);
      newNo = parseInt(hunkHeader[2]!, 10);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("+")) {
      current.lines.push({ type: "added", oldNo: null, newNo, text: raw.slice(1) });
      newNo++;
      added++;
    } else if (raw.startsWith("-")) {
      current.lines.push({ type: "removed", oldNo, newNo: null, text: raw.slice(1) });
      oldNo++;
      removed++;
    } else if (raw.startsWith(" ")) {
      current.lines.push({ type: "context", oldNo, newNo, text: raw.slice(1) });
      oldNo++;
      newNo++;
    }
  }
  if (current) hunks.push(current);
  if (hunks.length === 0) return null;
  return { hunks, added, removed, isIdentical: added + removed === 0, isNewFile: false };
}

/** What the host's `sandbox:jail-spawn` gives back (see agent-sh's jail-harness.ts). */
interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  ingress?: () => Promise<{ url: string; close(): void }>;
  check(): { note: string };
  done(): { note: string };
}

interface SubmitEvent {
  query: string;
  readOnly?: boolean;
  jail?: boolean | object;
}

/** The jail a query asks for: its options, and whether the project is
 *  read-only in it (r). */
interface JailWant {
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

/** A free TCP port on this machine's loopback (a jail without its own
 *  network shares it). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** Until `proc` prints that its server listens (or fails, or `ms` pass). */
function serverUp(proc: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => fail(`no server after ${Math.round(ms / 1000)}s`), ms);
    const fail = (why: string) => {
      clearTimeout(timer);
      reject(new Error(`${why}${output.trim() ? `\n${output.trim().split("\n").slice(-6).join("\n")}` : ""}`));
    };
    proc.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (/opencode server listening/.test(output)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr!.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4000); });
    proc.once("error", (err) => fail(`cannot start opencode: ${err.message}`));
    proc.once("exit", (code) => fail(`opencode exited (${code})`));
  });
}

export default function activate(ctx: ExtensionContext): void {
  const { bus, call } = ctx;
  const compositor = ctx.shell?.compositor;

  const cwd = (): string => {
    const v = call("cwd");
    return typeof v === "string" && v ? v : process.cwd();
  };

  /** Whether the host can build a jail here (older hosts cannot). */
  const jailAvailable = (): boolean => {
    try {
      return (call("sandbox:jail-status") as { available?: boolean } | null)?.available === true;
    } catch {
      return false;
    }
  };

  let runtime: { client: OpencodeClient; server: { url: string; close(): void } } | null = null;
  /** How the server runs ("plain", or its jail's options), and its jail. */
  let runtimeKey = "plain";
  let runtimeJail: JailSpawn | null = null;
  /** The jail the session was last told about (its key), or "plain". */
  let told = "plain";
  let sessionId: string | null = null;
  // opencode treats `directory` as the project ID and routes its SSE event
  // stream per-project. If we let prompts use the user's PTY cwd freely,
  // an in-shell `cd` switches opencode's project mid-session and our SSE
  // (opened on the original project) goes silent — including for tool
  // events. Pin everything to the directory captured at session.create;
  // the agent still learns the user's real cwd via <shell_events> and
  // can operate elsewhere through absolute paths or `cd && cmd` in Bash.
  let sessionDirectory: string | null = null;
  let serverAbort: AbortController | null = null;
  let streamAbort: AbortController | null = null;
  let booting = true;

  const announcedTools = new Set<string>();
  const completedTools = new Set<string>();
  // message.part.delta only carries `field` ("text"), not the part's
  // type. Cache type from message.part.updated to route deltas correctly
  // (text → response, reasoning → thinking).
  const partKinds = new Map<string, string>();
  let turnText = "";

  // prompt() and SSE deltas race; resolve the turn on session.idle.
  let pendingTurnEnd: (() => void) | null = null;
  let turnIdleSeen = false;
  let turnError: string | null = null;

  let pickerOpen = false;
  const eventQueue: Event[] = [];
  const drainQueue = (): void => {
    const events = eventQueue.splice(0);
    for (const ev of events) handleEvent(ev);
  };

  // After Ctrl+C, opencode emits a tail of tool / error state for the
  // aborted turn. Suppress until the next turn so it doesn't restart the
  // spinner or replay dead tool entries.
  let cancelledTurn = false;

  const listeners: Array<{ event: string; fn: Function }> = [];

  function toolKind(name: string): string {
    const n = name.toLowerCase();
    if (n === "read") return "read";
    if (n === "edit" || n === "patch") return "edit";
    if (n === "write") return "write";
    if (n === "glob" || n === "grep" || n === "list") return "search";
    if (n === "bash" || n === "shell") return "execute";
    return "execute";
  }

  function formatToolCall(name: string, input: Record<string, unknown>): string {
    const str = (v: unknown) => typeof v === "string" ? v : "";
    const n = name.toLowerCase();
    if (n === "bash" || n === "shell") return `$ ${str(input.command)}`;
    if (n === "read" || n === "edit" || n === "write") return str(input.filePath ?? input.file_path ?? input.path);
    if (n === "grep" || n === "glob") return `${str(input.pattern)} ${str(input.path)}`.trim();
    return name;
  }

  function toolLocations(input: Record<string, unknown>): { path: string; line?: number | null }[] | undefined {
    const raw = input.filePath ?? input.file_path ?? input.path;
    if (typeof raw !== "string") return undefined;
    const line = (input.line_number ?? input.line ?? input.offset) as number | undefined;
    return [{ path: raw, line: line ?? null }];
  }

  function handleToolPart(part: ToolPart): void {
    const { callID, tool: toolName, state } = part;
    // Question tool is presented via an interactive picker (see question.asked) —
    // skip the timeline entry to avoid a duplicate "running" bar.
    if (toolName === "question") return;
    const kind = toolKind(toolName);

    if (state.status !== "pending" && !announcedTools.has(callID)) {
      announcedTools.add(callID);
      bus.emit("agent:tool-started", {
        title: toolName,
        name: toolName,
        toolCallId: callID,
        kind,
        locations: toolLocations(state.input ?? {}),
        rawInput: state.input,
        displayDetail: formatToolCall(toolName, state.input ?? {}),
      });
    }

    if ((state.status === "completed" || state.status === "error") && !completedTools.has(callID)) {
      completedTools.add(callID);
      const isError = state.status === "error";
      const rawOutput = isError ? state.error : state.output;

      let resultDisplay: { summary?: string; body?: { kind: "diff"; diff: DiffResult; filePath: string } } | undefined;
      if (!isError && state.status === "completed") {
        const filePath = state.input?.filePath as string | undefined;
        let diff: DiffResult | null = null;
        if (toolName === "edit") {
          const patch = (state.metadata as any)?.filediff?.patch as string | undefined;
          if (patch) diff = parseUnifiedDiff(patch);
        } else if (toolName === "write") {
          // Overwrites of existing files render as new-file diffs —
          // opencode doesn't surface old content.
          const content = state.input?.content as string | undefined;
          if (typeof content === "string") diff = computeDiff(null, content);
        }
        if (diff && filePath && !diff.isIdentical) {
          const summary = diff.isNewFile
            ? `+${diff.added}`
            : `+${diff.added} -${diff.removed}`;
          resultDisplay = {
            summary,
            body: { kind: "diff", diff, filePath },
          };
        }
      }

      bus.emitTransform("agent:tool-completed", {
        toolCallId: callID,
        exitCode: isError ? 1 : 0,
        rawOutput,
        kind,
        resultDisplay,
      });
      bus.emit("agent:tool-output", {
        tool: toolName,
        output: typeof rawOutput === "string" ? rawOutput : "",
        exitCode: isError ? 1 : 0,
      });
    }
  }

  function emitTextDelta(text: string): void {
    bus.emitTransform("agent:response-chunk", {
      blocks: [{ type: "text" as const, text }],
    });
    turnText += text;
  }


  function handleEvent(event: Event): void {
    if (pickerOpen) { eventQueue.push(event); return; }
    if (!sessionId) return;
    const evType = (event as any).type as string;
    const props = (event as any).properties ?? {};
    const sid = props.sessionID;
    if (typeof sid === "string" && sid !== sessionId) return;

    if (cancelledTurn) {
      // Only let through what unblocks onSubmit. Clearing the flag earlier
      // (e.g. on session.error) lets the trailing bash part.updated slip
      // past and restart the spinner.
      if (evType === "session.idle" || evType === "session.error") {
        turnIdleSeen = true;
        pendingTurnEnd?.();
      }
      return;
    }

    switch (evType) {
      // message.part.delta is undocumented in the SDK's Event union but
      // the SSE consumer yields it. Drop chunks for unknown partIDs —
      // misrouting bleeds reasoning into the response or vice versa.
      case "message.part.delta": {
        if (typeof props.delta !== "string" || !props.delta) break;
        const kind = partKinds.get(props.partID);
        if (kind === "reasoning") bus.emit("agent:thinking-chunk", { text: props.delta });
        else if (kind === "text") emitTextDelta(props.delta);
        break;
      }
      case "message.part.updated": {
        const part = props.part as Part | undefined;
        if (!part) break;
        partKinds.set(part.id, part.type);
        if (part.type === "tool") handleToolPart(part);
        break;
      }
      case "session.idle": {
        turnIdleSeen = true;
        pendingTurnEnd?.();
        break;
      }
      case "session.error": {
        const err = props.error as { message?: string } | undefined;
        const message = err?.message ?? "opencode session error";
        // session.prompt() does not always reject on session error;
        // drive turn-end ourselves and abort to unstick a hanging prompt().
        turnError = message;
        bus.emit("agent:error", { message });
        turnIdleSeen = true;
        pendingTurnEnd?.();
        if (runtime && sessionId) {
          runtime.client.session
            .abort({ sessionID: sessionId, directory: sessionDirectory ?? undefined })
            .catch(() => { /* abort is best-effort */ });
        }
        break;
      }
      case "question.asked": {
        const req = props as QuestionRequest;
        if (!runtime) break;
        if (!compositor) {
          runtime.client.question
            .reject({ requestID: req.id, directory: sessionDirectory ?? undefined })
            .catch(() => { /* best-effort */ });
          bus.emit("ui:error", {
            message: `opencode-bridge: rejected interactive question (no shell host): ${req.questions.map((q) => q.question).join("; ")}`,
          });
          break;
        }
        pickerOpen = true;
        const ui = createToolUI(bus, compositor.surface("agent"));
        ui.custom(createQuestionSession(req.questions)).then(async (result: QuestionResult) => {
          try {
            if (!runtime) return;
            // Record the question + answer as a synthetic tool entry so the
            // timeline shows what was asked and what the user picked.
            const callID = `question-${req.id}`;
            const detail = req.questions.length === 1
              ? req.questions[0]!.question
              : req.questions.map((q, i) => `${q.header || `Q${i + 1}`}: ${q.question}`).join("; ");
            bus.emit("agent:tool-started", {
              title: "question",
              name: "question",
              toolCallId: callID,
              kind: "execute",
              displayDetail: detail,
            });
            if (result.cancelled) {
              bus.emitTransform("agent:tool-completed", {
                toolCallId: callID,
                exitCode: 1,
                rawOutput: "cancelled",
                kind: "execute",
                resultDisplay: { summary: "cancelled" },
              });
              runtime.client.question
                .reject({ requestID: req.id, directory: sessionDirectory ?? undefined })
                .catch(() => { /* best-effort */ });
              return;
            }
            const summary = result.answers.length === 1
              ? result.answers[0]!.join(", ")
              : result.answers
                  .map((ans, i) => `${req.questions[i]!.header || `Q${i + 1}`}: ${ans.join(", ")}`)
                  .join("; ");
            bus.emitTransform("agent:tool-completed", {
              toolCallId: callID,
              exitCode: 0,
              rawOutput: summary,
              kind: "execute",
              resultDisplay: { summary },
            });
            try {
              await runtime.client.question.reply({
                requestID: req.id,
                answers: result.answers,
                directory: sessionDirectory ?? undefined,
              });
            } catch (err) {
              bus.emit("agent:error", {
                message: err instanceof Error ? err.message : String(err),
              });
            }
          } finally {
            pickerOpen = false;
            if (result.cancelled) {
              eventQueue.length = 0;
              cancelledTurn = true;
              pendingTurnEnd?.();
            } else {
              drainQueue();
            }
          }
        });
        break;
      }
      case "permission.asked": {
        const req = props as PermissionRequest;
        if (!runtime) break;
        const detail = req.patterns.length > 0
          ? `${req.permission}: ${req.patterns.join(", ")}`
          : req.permission;
        const finish = (reply: "once" | "always" | "reject", opts?: { note?: string; skipReply?: boolean }) => {
          if (reply === "reject") {
            const callID = `permission-${req.id}`;
            const summary = opts?.note ? `denied (${opts.note})` : `denied: ${detail}`;
            bus.emit("agent:tool-started", {
              title: "permission",
              name: "permission",
              toolCallId: callID,
              kind: "execute",
              displayDetail: detail,
            });
            bus.emitTransform("agent:tool-completed", {
              toolCallId: callID,
              exitCode: 1,
              rawOutput: summary,
              kind: "execute",
              resultDisplay: { summary },
            });
          }
          if (!runtime || opts?.skipReply) return;
          runtime.client.permission
            .reply({ requestID: req.id, reply, directory: sessionDirectory ?? undefined })
            .catch((err) => {
              bus.emit("agent:error", {
                message: err instanceof Error ? err.message : String(err),
              });
            });
        };
        if (!compositor) {
          finish("reject", { note: "no shell host" });
          bus.emit("ui:error", {
            message: `opencode-bridge: rejected permission (no shell host): ${detail}`,
          });
          break;
        }
        pickerOpen = true;
        const ui = createToolUI(bus, compositor.surface("agent"));
        ui.custom(createPermissionSession(req, bus)).then((result: PermissionResult) => {
          try {
            finish(result.reply, result.cancelled ? { skipReply: true } : undefined);
          } finally {
            pickerOpen = false;
            if (result.cancelled) {
              // Let onSubmit's finally emit the single agent:processing-done;
              // a second one here races and stacks prompts.
              eventQueue.length = 0;
              cancelledTurn = true;
              pendingTurnEnd?.();
            } else {
              drainQueue();
            }
          }
        });
        break;
      }
    }
  }

  /** opencode's server: through the SDK, or in the host's jail around `dir`. */
  async function startRuntime(want: JailWant | null, dir: string): Promise<void> {
    serverAbort = new AbortController();
    if (!want) {
      // port: 0 dodges collision with SDK default 4096 (override via OPENCODE_SDK_PORT).
      const port = process.env.OPENCODE_SDK_PORT ? Number(process.env.OPENCODE_SDK_PORT) : 0;
      runtime = await createOpencode({ signal: serverAbort.signal, port });
      runtimeKey = "plain";
      runtimeJail = null;
    } else {
      const port = await freePort();
      const made = call("sandbox:jail-spawn", {
        argv: ["opencode", "serve", "--hostname=127.0.0.1", `--port=${port}`],
        cwd: dir, env: process.env, harness: "opencode", jail: want.jail, readOnlyProject: want.readOnly, ingressPort: port,
      }) as JailSpawn | { error: string } | null | undefined;
      if (!made || "error" in made || !made.ingress) {
        throw new Error(`no jail: ${made && "error" in made ? made.error : "this agent-sh cannot build one"}`);
      }
      const proc = spawn(made.file, made.args, { cwd: dir, env: made.env, stdio: ["ignore", "pipe", "pipe"] });
      // agent-sh leaving takes the server along.
      const stopWithUs = () => { if (proc.exitCode === null) proc.kill(); };
      process.once("exit", stopWithUs);
      proc.once("close", () => {
        process.off("exit", stopWithUs);
        const note = made.done().note;
        if (note) bus.emit("ui:info", { message: note });
      });
      try {
        await serverUp(proc, 30_000);
      } catch (err) {
        stopWithUs();
        throw err;
      }
      const ingress = await made.ingress();
      runtime = {
        client: createOpencodeClient({ baseUrl: ingress.url }),
        server: { url: ingress.url, close: () => { ingress.close(); stopWithUs(); } },
      };
      runtimeKey = JSON.stringify(want);
      runtimeJail = made;
    }
    streamAbort = new AbortController();
    // Subscribe before creating the session so we don't miss early events.
    void consumeEvents(runtime.client, streamAbort.signal);
  }

  function stopRuntime(): void {
    streamAbort?.abort();
    serverAbort?.abort();
    runtime?.server.close();
    runtime = null;
    runtimeKey = "plain";
    runtimeJail = null;
  }

  /** What the agent is told about its jail, at the start of a prompt. */
  const jailNote = (want: JailWant): string => {
    try {
      const info = call("sandbox:jail-instructions", {
        cwd: sessionDirectory ?? cwd(), jail: want.jail, readOnlyProject: want.readOnly, harness: "opencode", shell: "Bash", suggest: "",
      }) as { text?: unknown } | null;
      return typeof info?.text === "string" ? info.text : "";
    } catch {
      return "";
    }
  };

  async function consumeEvents(client: OpencodeClient, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const result = await client.event.subscribe({}, { signal });
        for await (const ev of result.stream) {
          if (signal.aborted) return;
          handleEvent(ev as Event);
        }
      } catch {
        if (signal.aborted) return;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  const wireListeners = () => {
    const onSubmit = async (e: SubmitEvent) => {
      const userQuery = e.query;
      if (!runtime || !sessionId) {
        bus.emit("agent:error", {
          message: booting ? "opencode is still starting up..." : "opencode session not initialized",
        });
        bus.emit("agent:processing-done", {});
        return;
      }

      bus.emit("agent:query", { query: userQuery });
      bus.emit("agent:processing-start", {});

      // A jail is fixed when the server starts: another one (j, r or w
      // flipped) restarts it. The session goes on: opencode keeps it on disk.
      const want = jailWant(e.jail, e.readOnly);
      const key = want ? JSON.stringify(want) : "plain";
      if (key !== runtimeKey) {
        const where = !want ? "outside the jail" : want.readOnly ? "in a jail, the project read-only" : "in a jail";
        bus.emit("ui:info", { message: `(opencode: restarting ${where})` });
        stopRuntime();
        try {
          await startRuntime(want, sessionDirectory ?? cwd());
        } catch (err) {
          bus.emit("agent:error", { message: `opencode: ${err instanceof Error ? err.message : String(err)}` });
          bus.emit("agent:processing-done", {});
          return;
        }
      }
      const client = runtime!.client;
      turnText = "";
      cancelledTurn = false;
      turnIdleSeen = false;
      turnError = null;
      // Set the idle waiter BEFORE prompt() so a fast session.idle can't
      // race in before we're listening.
      const idlePromise = new Promise<void>((resolve) => {
        pendingTurnEnd = () => { resolve(); pendingTurnEnd = null; };
      });

      const ctxText = String(call("query-context:build") ?? "").trim();
      // What the session was told about a jail, when that changed.
      let jailText = "";
      if (want && told !== key) jailText = jailNote(want);
      else if (!want && told !== "plain") jailText = "You no longer run in a jail: what was said about one before no longer applies.";
      if (jailText) told = key;
      const finalPrompt = [jailText && `<agent-sh>\n${jailText}\n</agent-sh>`, ctxText, userQuery].filter(Boolean).join("\n\n");

      try {
        const res = await client.session.prompt({
          sessionID: sessionId,
          directory: sessionDirectory ?? undefined,
          parts: [{ type: "text", text: finalPrompt }],
        });
        if (!turnIdleSeen) {
          await Promise.race([
            idlePromise,
            new Promise<void>((r) => setTimeout(r, 60_000)),
          ]);
        }
        if (turnError) {
          bus.emitTransform("agent:response-done", { response: "" });
        } else {
          // Fallback if SSE never delivered text (network blip, missed
          // partKinds entry); the prompt response always carries the final.
          if (!turnText && res.data?.parts) {
            for (const p of res.data.parts) {
              if (p.type === "text" && p.text) turnText += p.text;
            }
            if (turnText) {
              bus.emitTransform("agent:response-chunk", {
                blocks: [{ type: "text" as const, text: turnText }],
              });
            }
          }
          bus.emitTransform("agent:response-done", { response: turnText });
        }
      } catch (err) {
        if (!turnError) {
          bus.emit("agent:error", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        pendingTurnEnd = null;
        // Protected paths the turn made are moved away, refused hosts named.
        const note = runtimeJail?.check().note;
        if (note) bus.emit("ui:info", { message: note });
        bus.emit("agent:processing-done", {});
      }
    };

    const onCancel = async () => {
      if (!runtime || !sessionId) return;
      try {
        await runtime.client.session.abort({ sessionID: sessionId, directory: sessionDirectory ?? undefined });
      } catch { /* abort is best-effort */ }
    };

    const onReset = async () => {
      if (!runtime) return;
      announcedTools.clear();
      completedTools.clear();
      partKinds.clear();
      // /reset is the one moment we deliberately let the project switch.
      sessionDirectory = cwd();
      const res = await runtime.client.session.create({ directory: sessionDirectory });
      sessionId = res.data?.id ?? null;
      told = "plain";
    };

    bus.on("agent:submit", onSubmit);
    bus.on("agent:cancel-request", onCancel);
    bus.on("agent:reset-session", onReset);
    listeners.push(
      { event: "agent:submit", fn: onSubmit },
      { event: "agent:cancel-request", fn: onCancel },
      { event: "agent:reset-session", fn: onReset },
    );
  };

  const unwireListeners = () => {
    for (const { event, fn } of listeners) bus.off(event as any, fn as any);
    listeners.length = 0;
  };

  bus.emit("agent:register-backend", {
    name: "opencode",
    // Its own tools decide what runs; a jail holds the whole server, and
    // read-only is that jail with the project read-only.
    capabilities: {
      get jail() { return jailAvailable(); },
      get readOnly() { return jailAvailable(); },
    },
    start: async () => {
      try {
        await startRuntime(null, cwd());
        sessionDirectory = cwd();
        const res = await runtime!.client.session.create({ directory: sessionDirectory });
        sessionId = res.data?.id ?? null;
        if (!sessionId) throw new Error("session.create returned no id");

        wireListeners();
        booting = false;
        bus.emit("agent:info", { name: "opencode", version: "2.x" });
      } catch (err) {
        booting = false;
        bus.emit("ui:error", {
          message: `opencode-bridge: failed to initialize — ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    kill: () => {
      unwireListeners();
      stopRuntime();
      sessionId = null;
      sessionDirectory = null;
      announcedTools.clear();
      completedTools.clear();
      partKinds.clear();
      booting = true;
    },
  });
}

// ── Interactive question picker ──────────────────────────────────

type QuestionResult = { answers: string[][]; cancelled: boolean };
type PermissionResult = { reply: "once" | "always" | "reject"; cancelled?: boolean };

function isKey(data: string, key: string): boolean {
  switch (key) {
    case "up":     return data === "\x1b[A" || data === "\x1bOA";
    case "down":   return data === "\x1b[B" || data === "\x1bOB";
    case "left":   return data === "\x1b[D" || data === "\x1bOD";
    case "right":  return data === "\x1b[C" || data === "\x1bOC";
    case "enter":  return data === "\r" || data === "\n";
    case "escape": return data === "\x1b";
    case "tab":    return data === "\t";
    default:       return data === key;
  }
}

function createQuestionSession(questions: QuestionInfo[]): InteractiveSession<QuestionResult> {
  const isMulti = questions.length > 1;
  let tab = 0;
  let optionIdx = 0;
  // Per-question selected option indices (set, to support `multiple`).
  const selections: Set<number>[] = questions.map(() => new Set());

  return {
    render(width) {
      const w = Math.min(80, width);
      const lines: string[] = [];
      const q = questions[tab]!;
      const sel = selections[tab]!;

      lines.push(`${p.muted}${"─".repeat(w)}${p.reset}`);

      if (isMulti) {
        const tabs = questions.map((qq, i) => {
          const answered = selections[i]!.size > 0;
          const active = i === tab;
          const box = answered ? "■" : "□";
          const label = ` ${box} ${qq.header || `Q${i + 1}`} `;
          return active
            ? `${p.accent}${p.bold}${label}${p.reset}`
            : `${p.muted}${label}${p.reset}`;
        });
        lines.push(` ${tabs.join(" ")}`);
        lines.push("");
      }

      lines.push(` ${q.question}`);
      lines.push("");
      for (let i = 0; i < q.options.length; i++) {
        const opt = q.options[i]!;
        const cursor = i === optionIdx ? p.accent : "";
        const reset = i === optionIdx ? p.reset : "";
        const arrow = i === optionIdx ? `${p.accent}>${p.reset} ` : "  ";
        const mark = q.multiple
          ? (sel.has(i) ? "[x]" : "[ ]")
          : (sel.has(i) ? "(o)" : "( )");
        lines.push(`${arrow}${cursor}${mark} ${i + 1}. ${opt.label}${reset}`);
        if (opt.description) {
          lines.push(`     ${p.muted}${opt.description}${p.reset}`);
        }
      }

      lines.push("");
      const navKeys = isMulti ? "Tab/←→ switch • " : "";
      const actionKeys = q.multiple
        ? "↑↓ navigate • Space toggle • Enter confirm • Esc cancel"
        : "↑↓ navigate • Enter select • Esc cancel";
      lines.push(` ${p.dim}${navKeys}${actionKeys}${p.reset}`);
      lines.push(`${p.muted}${"─".repeat(w)}${p.reset}`);
      return lines;
    },

    handleInput(data, done) {
      const q = questions[tab]!;
      const sel = selections[tab]!;

      if (isKey(data, "escape")) {
        done({ answers: [], cancelled: true });
        return;
      }

      if (isMulti) {
        if (isKey(data, "tab") || isKey(data, "right")) {
          tab = (tab + 1) % questions.length;
          optionIdx = 0;
          return;
        }
        if (isKey(data, "left")) {
          tab = (tab - 1 + questions.length) % questions.length;
          optionIdx = 0;
          return;
        }
      }

      if (isKey(data, "up")) {
        optionIdx = Math.max(0, optionIdx - 1);
        return;
      }
      if (isKey(data, "down")) {
        optionIdx = Math.min(q.options.length - 1, optionIdx + 1);
        return;
      }

      if (q.multiple && data === " ") {
        if (sel.has(optionIdx)) sel.delete(optionIdx); else sel.add(optionIdx);
        return;
      }

      if (isKey(data, "enter")) {
        if (!q.multiple) {
          sel.clear();
          sel.add(optionIdx);
        }
        if (sel.size === 0) return;

        const allAnswered = selections.every((s) => s.size > 0);
        if (!isMulti || allAnswered) {
          const answers = questions.map((qq, i) =>
            Array.from(selections[i]!).map((idx) => qq.options[idx]!.label),
          );
          done({ answers, cancelled: false });
          return;
        }
        const next = selections.findIndex((s) => s.size === 0);
        if (next !== -1) {
          tab = next;
          optionIdx = 0;
        }
      }
    },
  };
}

function createPermissionSession(
  req: PermissionRequest,
  bus: { on: (e: "agent:cancel-request", fn: () => void) => void; off: (e: "agent:cancel-request", fn: () => void) => void },
): InteractiveSession<PermissionResult> {
  let cancelHandler: (() => void) | null = null;
  // Cast widens onMount: the vendored agent-sh type still declares the 1-arg signature.
  const onMount = ((_invalidate: () => void, done: (r: PermissionResult) => void): void => {
    cancelHandler = () => done({ reply: "reject", cancelled: true });
    bus.on("agent:cancel-request", cancelHandler);
  }) as InteractiveSession<PermissionResult>["onMount"];
  return {
    onMount,
    onUnmount() {
      if (cancelHandler) bus.off("agent:cancel-request", cancelHandler);
      cancelHandler = null;
    },
    render(_width) {
      const lines: string[] = [];
      lines.push(` ${p.warning}${p.bold}Permission required: ${req.permission}${p.reset}`);

      const meta = req.metadata ?? {};
      const cmd = typeof meta.command === "string" ? meta.command : null;
      const file = typeof meta.file === "string"
        ? meta.file
        : typeof meta.path === "string" ? meta.path : null;
      if (cmd) {
        for (const line of cmd.split("\n").slice(0, 6)) {
          lines.push(`   ${p.dim}${line}${p.reset}`);
        }
      } else if (file) {
        lines.push(`   ${p.dim}${file}${p.reset}`);
      }

      if (req.patterns.length > 0 && !cmd && !file) {
        for (const pat of req.patterns) {
          lines.push(`   ${p.dim}${pat}${p.reset}`);
        }
      }

      lines.push(` ${p.dim}[y] allow once  [a] allow always  [n] reject${p.reset}`);
      return lines;
    },

    handleInput(data, done) {
      if (isKey(data, "escape") || data === "n" || data === "N") {
        done({ reply: "reject" });
      } else if (data === "y" || data === "Y" || isKey(data, "enter")) {
        done({ reply: "once" });
      } else if (data === "a" || data === "A") {
        done({ reply: "always" });
      }
    },
  };
}
