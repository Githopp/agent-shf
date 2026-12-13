#!/usr/bin/env node
// A scripted pi in RPC mode (JSON lines over stdio) for tests/bridges/pi-bridge:
// the program the bridge runs as a process of its own. Its arguments are pi's
// (`--mode rpc --session-dir … [--session …] -e …`).
//
//   FAKE_PI_LOG = <file>   append every record it receives; its argv, cwd and
//                          the session file it writes first
//
// `pi --version` prints 9.9.9-fake and leaves. A prompt answers
// "echo: <message>", with what AGENT_SH_PI_RUN said of the run
// (" [mode: …]" or " [replaced: …]", " [jail: …]"). The last line of the
// message says what else happens: "think" streams thinking, "tool" streams a
// bash tool's output, "edit" reports an edit with a diff, "slow" waits for a
// followUp or an abort, a message ending in "suggest" calls suggest_command.
// At start it asks the client a confirm dialog (answered or not, it goes on).
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("9.9.9-fake\n");
  process.exit(0);
}

const log = (record) => {
  if (process.env.FAKE_PI_LOG) fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(record) + "\n");
};
const arg = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
// The session file: the one it was given (carried over), else one of its own.
const sessionFile = arg("--session") ?? path.join(arg("--session-dir") ?? "/tmp", "fake-session.jsonl");
// Logged with argv and cwd, so a test can tell which file a process writes to.
log({ argv: args, cwd: process.cwd(), sessionFile });

const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const respond = (id, command, data) => send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
const MODELS = [{ id: "m1", provider: "p" }, { id: "m2", provider: "p" }];
let model = MODELS[0];
let thinking = "low";
const prompts = [];
/** The run a "slow" prompt left open: a followUp or an abort ends it. */
let open = null;

send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Trust this folder?", message: "?" });

/** What agent-sh wrote for this prompt: the mode's prompt and the jail's notes. */
const runSettings = () => {
  try { return JSON.parse(fs.readFileSync(process.env.AGENT_SH_PI_RUN, "utf8")); } catch { return {}; }
};

const said = (message, run) =>
  `echo: ${message}`
  + (run.mode ? (run.mode.mode === "replace" ? ` [replaced: ${run.mode.text}]` : ` [mode: ${run.mode.text}]`) : "")
  + (run.jail ? ` [jail: ${run.jail.split("\n")[0]}]` : "");

/** The open run is over: its text, then the end of the run and of the turn. */
const settle = (text) => {
  open = null;
  if (text) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
  send({ type: "agent_end" });
  send({ type: "agent_settled", aborted: false });
};

function start(record) {
  const message = String(record.message ?? "");
  respond(record.id, "prompt", { disposition: "started" });
  prompts.push(message);
  fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: `r${prompts.length}`, message: { role: "user", content: message } }) + "\n");
  const text = said(message, runSettings());
  if (open) {
    // A followUp joins the run that is open, as pi takes it.
    settle(text);
    return;
  }
  const tail = message.trim().split("\n").pop() ?? "";
  send({ type: "agent_start" });
  if (tail.startsWith("think")) {
    send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "let me think" } });
  }
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
  if (tail.startsWith("slow")) {
    open = record;
    return;
  }
  if (tail.startsWith("tool")) {
    // All the output so far each time, cut to its tail at times.
    send({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
    for (const part of ["one\n", "one\ntwo\n", "one\ntwo\n", "two\nthree\n"]) {
      send({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: part }] } });
    }
    send({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, result: { content: [] } });
    send({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "pwd" } });
    send({ type: "tool_execution_update", toolCallId: "t2", toolName: "bash", partialResult: { content: [{ type: "text", text: "fresh\n" }] } });
    send({ type: "tool_execution_end", toolCallId: "t2", toolName: "bash", isError: false, result: { content: [] } });
  }
  if (tail.startsWith("edit")) {
    send({ type: "tool_execution_start", toolCallId: "t3", toolName: "edit", args: { path: "notes.txt" } });
    send({
      type: "tool_execution_end", toolCallId: "t3", toolName: "edit", isError: false,
      result: { content: [{ type: "text", text: "ok" }], details: { diff: " 1 one\n-2 old\n+2 new\n 3 three" } },
    });
  }
  if (tail.endsWith("suggest")) {
    send({ type: "tool_execution_start", toolCallId: "t4", toolName: "suggest_command", args: { command: "git status\n--short" } });
    send({ type: "tool_execution_end", toolCallId: "t4", toolName: "suggest_command", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
  }
  send({ type: "agent_end" });
  send({ type: "agent_settled", aborted: false });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    log(record);
    const { id, type } = record;
    switch (type) {
      case "get_state":
        respond(id, type, { model, thinkingLevel: thinking, sessionFile: fs.existsSync(sessionFile) ? sessionFile : undefined });
        break;
      case "get_available_models":
        respond(id, type, { models: MODELS });
        break;
      case "get_fork_messages":
        respond(id, type, { messages: prompts.map((text, i) => ({ entryId: `r${i + 1}`, text })) });
        break;
      case "get_session_stats":
        respond(id, type, { contextUsage: { tokens: 1200, contextWindow: 200000, percent: 1 } });
        break;
      case "prompt":
        start(record);
        break;
      case "set_model":
        model = MODELS.find((m) => m.id === record.modelId && m.provider === record.provider) ?? model;
        respond(id, type, model);
        break;
      case "set_thinking_level":
        thinking = record.level;
        respond(id, type);
        break;
      case "fork":
        prompts.length = Math.max(0, Number(String(record.entryId).slice(1)) - 1);
        respond(id, type, { text: "x", cancelled: false });
        break;
      case "compact":
        respond(id, type, {});
        break;
      case "abort":
        respond(id, type);
        if (open) settle();
        break;
      case "new_session":
        prompts.length = 0;
        respond(id, type, { cancelled: false });
        break;
      case "extension_ui_response":
        break;
      default:
        send({ id, type: "response", command: type, success: false, error: `no ${type}` });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
