#!/usr/bin/env node
// A scripted `claude -p --input-format stream-json --output-format
// stream-json` for tests/bridges/claude-code-bridge: the program the bridge
// runs, one process per query.
//
//   FAKE_CLAUDE_LOG = <file>   append its argv and cwd, then every record it
//                              receives on stdin, and {"stdinClosed": true,
//                              "afterBackground": <bool>} when stdin closes
//                              (afterBackground: a background scenario had
//                              sent its second result)
//
// The session is the one --resume names (forked with --fork-session: its id
// plus "-fork"), else "sess-new" — with --agent=<name>, "sess-new-<name>".
// Every init carries the fixed list of agents claude loaded for the folder:
// ["claude", "Explore", "general-purpose", "orchestrator", "vibe-coder"].
// A prompt's last line says what happens:
//   (anything)  streams "echo: <line>" as text
//   think       streams thinking, then text
//   tool        runs a Bash tool (ls), then text
//   suggest     calls suggest_command with a two-line command
//   edit        writes notes.txt in its folder with the Write tool
//   slow        streams "partial" and waits for an interrupt
//   fail        says "boom: not logged in" on stderr and leaves (exit 2)
//   apierror    answers with an error result and no text
//   limit       streams text, then the API refuses the next request (429): a
//               synthetic assistant message and an error result, both with
//               the same text (recorded from claude 2.1.358)
//   limit-first the same, but refused before any text was streamed
//   retry       the API is overloaded: four api_retry messages with growing
//               delays (not waited for here), then text
//   ask         asks the client a control request first
//   background  runs a subagent in the background: a first result while the
//               task runs, then — also if stdin closed meanwhile — the
//               subagent's messages, the emptied task list and a second turn
//               with its own result. It does not leave on stdin close while
//               the task is pending; an interrupt ends the turn early
//   background-early  like background, but the task finishes before the main
//               result: its task_notification (run_id "run-1", the same id
//               sent twice) comes first, and the turn it starts follows
//               ~300 ms later — also if stdin closed meanwhile — ending in a
//               result whose origin is {kind: "task-notification", runId:
//               "run-1"}
// The assistant message of a turn has the uuid "u-<line>" (a second turn:
// "u-<line>-2"). Main-chain messages have parent_tool_use_id null; the
// background scenario's subagent messages have it set, with uuids "u-sub-1"
// and "u-sub-2" of their own.
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const discovery = args.includes("--no-session-persistence");
const discoveryMode = process.env.FAKE_CLAUDE_DISCOVERY ?? "none";
const initModel = process.env.FAKE_CLAUDE_INIT_MODEL
  ? JSON.parse(process.env.FAKE_CLAUDE_INIT_MODEL)
  : undefined;
if (discovery && discoveryMode === "timeout") setTimeout(() => {}, 10_000);
const log = (record) => {
  if (process.env.FAKE_CLAUDE_LOG) {
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ ...record, ...(discovery ? { discovery: true } : {}) }) + "\n");
  }
};
log({ argv: args, cwd: process.cwd() });
if (discovery && discoveryMode === "timeout") {
  process.on("SIGTERM", () => {
    log({ stopped: "SIGTERM" });
    process.exit(143);
  });
}

const flag = (name) => {
  const at = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (at < 0) return undefined;
  return args[at].includes("=") ? args[at].slice(name.length + 1) : args[at + 1];
};
const resumed = flag("--resume");
const agent = flag("--agent");
const session = resumed ? (args.includes("--fork-session") ? `${resumed}-fork` : resumed) : agent ? `sess-new-${agent}` : "sess-new";

// All agents claude loaded for the folder, as every init reports them.
const AGENTS = ["claude", "Explore", "general-purpose", "orchestrator", "vibe-coder"];

const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const delta = (index, d) => send({ type: "stream_event", event: { type: "content_block_delta", index, delta: d } });
const text = (index, t) => {
  send({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "text", text: "" } } });
  delta(index, { type: "text_delta", text: t });
  send({ type: "stream_event", event: { type: "content_block_stop", index } });
};
const toolUse = (index, id, name, input) => {
  send({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } } });
  delta(index, { type: "input_json_delta", partial_json: JSON.stringify(input) });
  send({ type: "stream_event", event: { type: "content_block_stop", index } });
};
const toolResult = (id, content, uuid) =>
  send({ type: "user", uuid, session_id: session, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }] } });
const result = (extra = {}) => send({ type: "result", subtype: "success", is_error: false, session_id: session, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DISCOVERY_MODELS = [
  { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", resolvedModel: "claude-sonnet-4-5", displayName: "Sonnet 4.5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
  { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku 4.5", supportsEffort: null, supportedEffortLevels: null },
  { value: "overflow", resolvedModel: "claude-overflow", displayName: "Overflow", overflow: true },
];

function answerInitialize(record) {
  if (!discovery || record.request?.subtype !== "initialize") return;
  if (discoveryMode === "error") {
    process.stderr.write("boom: discovery failed\n");
    process.exitCode = 2;
    return;
  }
  if (discoveryMode === "unknown-option" && args.some((arg) => arg.startsWith("--thinking-display="))) {
    process.stderr.write("error: unknown option '--thinking-display=summarized'\n");
    process.exitCode = 1;
    return;
  }
  if (discoveryMode !== "reply" && discoveryMode !== "unknown-option") return;
  send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: record.request_id,
      response: {
        claude_code_version: "2.1.358",
        models: DISCOVERY_MODELS,
        account: { email: "private-account@example.invalid" },
        stored_login_organization_uuid: "private-organization-sentinel",
      },
    },
  });
}

function init() {
  send({
    type: "system", subtype: "init", session_id: session, cwd: process.cwd(), agents: AGENTS,
    ...(initModel !== undefined ? { model: initModel } : {}),
  });
}

let interrupted = false;
let waitingForInterrupt = null;
// The background scenario: a task runs between its first and second result.
let backgroundPending = false;
let backgroundFinished = false;
let stdinClosed = false;

async function answer(content) {
  const line = String(content).trim().split("\n").at(-1);
  init();
  const uuid = `u-${line}`;
  switch (line) {
    case "think":
      delta(0, { type: "thinking_delta", thinking: "considering" });
      text(1, "thought");
      break;
    case "tool":
      toolUse(0, "tool-1", "Bash", { command: "ls" });
      toolResult("tool-1", "file1.txt\nfile2.txt\n", "r-tool");
      text(1, "listed");
      break;
    case "suggest":
      toolUse(0, "tool-s", "mcp__agent-sh__suggest_command", { command: "ls -la\n| wc -l" });
      toolResult("tool-s", [{ type: "text", text: "Will place at the shell prompt: ls -la | wc -l" }], "r-suggest");
      break;
    case "edit": {
      toolUse(0, "tool-w", "Write", { file_path: "notes.txt", content: "new\nlines\n" });
      await sleep(80); // the bridge reads the file as it was first
      fs.writeFileSync(path.join(process.cwd(), "notes.txt"), "new\nlines\n");
      toolResult("tool-w", "File written", "r-edit");
      break;
    }
    case "slow":
      text(0, "partial");
      await new Promise((r) => { waitingForInterrupt = r; });
      send({ type: "user", session_id: session, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
      result({ subtype: "error_during_execution", is_error: true });
      return;
    case "fail":
      process.stderr.write("boom: not logged in\n");
      process.exit(2);
    case "apierror":
      result({ is_error: true, result: "Invalid API key · Please run /login" });
      return;
    case "limit":
    case "limit-first": {
      if (line === "limit") text(0, "I will look first.");
      const said = "You've hit your 5-hour limit · resets 4:30am";
      send({ type: "assistant", uuid, session_id: session, parent_tool_use_id: null, error: "rate_limit", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: said }] } });
      result({ is_error: true, api_error_status: 429, result: said });
      return;
    }
    case "retry":
      for (const [i, ms] of [539, 1247, 9857, 38981].entries()) {
        send({ type: "system", subtype: "api_retry", attempt: i + 1, max_retries: 10, retry_delay_ms: ms, error_status: i < 3 ? 529 : null, error: i < 3 ? "overloaded" : "unknown", session_id: session });
      }
      text(0, "done after retry");
      break;
    case "ask":
      send({ type: "control_request", request_id: "ask-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } });
      await sleep(50);
      text(0, `echo: ${line}`);
      break;
    case "background": {
      // A subagent runs in the background: the main turn ends while it runs,
      // and its finish starts a second turn on this same process.
      send({ type: "system", subtype: "background_tasks_changed", tasks: [{ id: "task-1", tool_use_id: "agent-1", status: "running" }] });
      text(0, "main turn. ");
      send({ type: "assistant", uuid, session_id: session, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "(whole message)" }] } });
      result();
      backgroundPending = true;
      await new Promise((r) => { waitingForInterrupt = r; setTimeout(r, 300); });
      waitingForInterrupt = null;
      if (interrupted) {
        // The interrupt stopped the task: the turn ends with an error result.
        backgroundPending = false;
        send({ type: "system", subtype: "background_tasks_changed", tasks: [] });
        send({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
        result({ subtype: "error_during_execution", is_error: true });
        if (stdinClosed) process.exit(interrupted ? 1 : 0);
        return;
      }
      // The subagent's own messages: parent_tool_use_id set, not the main chain's.
      send({ type: "assistant", uuid: "u-sub-1", session_id: session, parent_tool_use_id: "agent-1", message: { role: "assistant", content: [{ type: "text", text: "(subagent message)" }, { type: "tool_use", id: "sub-tool-1", name: "Bash", input: { command: "ls" } }] } });
      send({ type: "user", uuid: "u-sub-2", session_id: session, parent_tool_use_id: "agent-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "sub-tool-1", content: "sub output", is_error: false }] } });
      send({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      init();
      text(0, "second turn. ");
      send({ type: "assistant", uuid: `${uuid}-2`, session_id: session, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "(whole message)" }] } });
      result({ origin: { kind: "task-notification", task_id: "task-1" } });
      backgroundPending = false;
      backgroundFinished = true;
      // stdin may have closed meanwhile: leave now, else when it closes (or
      // after a while, so a client keeping it open cannot hang the test).
      if (stdinClosed) process.exit(interrupted ? 1 : 0);
      setTimeout(() => process.exit(interrupted ? 1 : 0), 2000);
      return;
    }
    case "background-early": {
      // The task finishes before the main turn's result: its notification
      // comes first, and the turn it starts runs after the main result.
      send({ type: "system", subtype: "background_tasks_changed", tasks: [{ id: "task-1", tool_use_id: "agent-1", status: "running" }] });
      text(0, "main turn. ");
      send({ type: "assistant", uuid, session_id: session, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "(whole message)" }] } });
      // The task is done before the main result: the emptied list and the
      // notification of it.
      send({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      send({ type: "system", subtype: "task_notification", run_id: "run-1", status: "completed", task_id: "task-1" });
      result();
      backgroundPending = true;
      await sleep(300);
      // The same run id can come twice; both copies precede the turn's result.
      send({ type: "system", subtype: "task_notification", run_id: "run-1", status: "completed", task_id: "task-1" });
      // The turn the notification starts, on this same process — also if
      // stdin closed meanwhile.
      init();
      text(0, "second turn. ");
      send({ type: "assistant", uuid: `${uuid}-2`, session_id: session, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "(whole message)" }] } });
      result({ origin: { kind: "task-notification", runId: "run-1", task_id: "task-1" } });
      backgroundPending = false;
      backgroundFinished = true;
      // stdin may have closed meanwhile: leave now, else when it closes (or
      // after a while, so a client keeping it open cannot hang the test).
      if (stdinClosed) process.exit(interrupted ? 1 : 0);
      setTimeout(() => process.exit(interrupted ? 1 : 0), 2000);
      return;
    }
    default:
      text(0, `echo: ${line}`);
  }
  send({ type: "assistant", uuid, session_id: session, message: { role: "assistant", content: [{ type: "text", text: "(whole message)" }] } });
  result();
}

createInterface({ input: process.stdin })
  .on("line", (raw) => {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return;
    }
    log(record);
    answerInitialize(record);
    if (record.type === "user") void answer(record.message?.content ?? "");
    if (record.type === "control_request" && record.request?.subtype === "interrupt") {
      interrupted = true;
      send({ type: "control_response", response: { subtype: "success", request_id: record.request_id, response: { still_queued: [] } } });
      waitingForInterrupt?.();
    }
  })
  .on("close", () => {
    stdinClosed = true;
    log({ stdinClosed: true, afterBackground: backgroundFinished });
    // Discovery leaves naturally so its response flushes; the timeout mode
    // stays alive until the bridge's five-second timer stops it.
    if (discovery) return;
    // A pending background scenario outlives stdin: like claude, it waits for
    // the task and runs the turn its finish starts before leaving.
    if (!backgroundPending) process.exit(interrupted ? 1 : 0);
  });
