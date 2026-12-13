#!/usr/bin/env node
// A scripted `claude -p --input-format stream-json --output-format
// stream-json` for tests/bridges/claude-code-bridge: the program the bridge
// runs, one process per query.
//
//   FAKE_CLAUDE_LOG = <file>   append its argv and cwd, then every record it
//                              receives on stdin
//
// The session is the one --resume names (forked with --fork-session: its id
// plus "-fork"), else "sess-new". A prompt's last line says what happens:
//   (anything)  streams "echo: <line>" as text
//   think       streams thinking, then text
//   tool        runs a Bash tool (ls), then text
//   suggest     calls suggest_command with a two-line command
//   edit        writes notes.txt in its folder with the Write tool
//   slow        streams "partial" and waits for an interrupt
//   fail        says "boom: not logged in" on stderr and leaves (exit 2)
//   apierror    answers with an error result and no text
//   ask         asks the client a control request first
// The assistant message of a turn has the uuid "u-<line>".
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const log = (record) => {
  if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(record) + "\n");
};
log({ argv: args, cwd: process.cwd() });

const flag = (name) => {
  const at = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (at < 0) return undefined;
  return args[at].includes("=") ? args[at].slice(name.length + 1) : args[at + 1];
};
const resumed = flag("--resume");
const session = resumed ? (args.includes("--fork-session") ? `${resumed}-fork` : resumed) : "sess-new";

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

let interrupted = false;
let waitingForInterrupt = null;

async function answer(content) {
  const line = String(content).trim().split("\n").at(-1);
  send({ type: "system", subtype: "init", session_id: session, cwd: process.cwd() });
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
    case "ask":
      send({ type: "control_request", request_id: "ask-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } });
      await sleep(50);
      text(0, `echo: ${line}`);
      break;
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
    if (record.type === "user") void answer(record.message?.content ?? "");
    if (record.type === "control_request" && record.request?.subtype === "interrupt") {
      interrupted = true;
      send({ type: "control_response", response: { subtype: "success", request_id: record.request_id, response: { still_queued: [] } } });
      waitingForInterrupt?.();
    }
  })
  .on("close", () => process.exit(interrupted ? 1 : 0));
