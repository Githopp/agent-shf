#!/usr/bin/env node
// A scripted pi in RPC mode (JSON lines over stdio) for tests/bridges/pi-bridge:
// what pi-bridge runs in a jail. Its arguments are pi's (`--session-dir`,
// `--session`, `-e`).
//
//   FAKE_PI_LOG = <file>   append every record it receives, and its argv first
//
// prompt answers "jailed: <message>", with what AGENT_SH_PI_RUN said
// (" [mode] [jail]"); a message ending in "suggest" calls suggest_command.
// At start it asks the client a confirm dialog (answered or not, it goes on).
import * as fs from "node:fs";
import * as path from "node:path";

const log = (record) => {
  if (process.env.FAKE_PI_LOG) fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(record) + "\n");
};
log({ argv: process.argv.slice(2) });
const arg = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const respond = (id, command, data) => send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
const MODELS = [{ id: "m1", provider: "p" }, { id: "m2", provider: "p" }];
let model = MODELS[0];
let thinking = "low";
// The session file: the one it was given (carried over), else one of its own.
const sessionFile = arg("--session") ?? path.join(arg("--session-dir") ?? "/tmp", "fake-session.jsonl");
const prompts = [];

send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Trust this folder?", message: "?" });

async function prompt(id, message) {
  respond(id, "prompt", { disposition: "started" });
  prompts.push(message);
  fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", id: `r${prompts.length}`, message: { role: "user", content: message } }) + "\n");
  let run = {};
  try { run = JSON.parse(fs.readFileSync(process.env.AGENT_SH_PI_RUN, "utf8")); } catch { /* none */ }
  const said = `jailed: ${message}${run.mode?.text ? ` [${run.mode.text}]` : ""}${run.jail ? ` [${run.jail.split("\n")[0]}]` : ""}`;
  send({ type: "agent_start" });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: said } });
  if (message.endsWith("suggest")) {
    send({ type: "tool_execution_start", toolCallId: "t1", toolName: "suggest_command", args: { command: "ls -la" } });
    send({ type: "tool_execution_end", toolCallId: "t1", toolName: "suggest_command", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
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
      case "prompt":
        void prompt(id, record.message);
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
      case "abort":
      case "new_session":
        respond(id, type, type === "new_session" ? { cancelled: false } : undefined);
        break;
      case "extension_ui_response":
        break;
      default:
        send({ id, type: "response", command: type, success: false, error: `no ${type}` });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
