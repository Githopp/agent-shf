#!/usr/bin/env node
// A scripted ACP agent (JSON-RPC 2.0 over stdio) for tests/bridges/acp-bridge.
//
//   FAKE_ACP_MODELS = models | config | none   how it lists models (default models)
//   FAKE_ACP_CRASH  = 1                        print a traceback and exit 1 at once
//   FAKE_ACP_AUTH   = 1                        session/new fails: authentication required
//   FAKE_ACP_LOG    = <file>                   append every message it receives
//   FAKE_ACP_LOAD   = 1                        offers loadSession (session/load)
//
// session/prompt answers by the prompt's last line:
//   "tools"  a tool call that asks for permission, then completes
//   "slow"   streams, then waits for session/cancel
//   "die"    exits mid-turn
//   "echo"   answers with the whole prompt it got
//   "shell: <command>"  runs it with sh where the agent runs; answers its output
//   other    a thought and "Hello world"
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

if (process.env.FAKE_ACP_CRASH === "1") {
  process.stderr.write("Traceback (most recent call last):\nImportError: cannot import name 'AcpMcpServer'\n");
  process.exit(1);
}

const modelsMode = process.env.FAKE_ACP_MODELS ?? "models";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const log = (message) => {
  // Not where it cannot write (a read-only jail): it answers all the same.
  if (process.env.FAKE_ACP_LOG) try { fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(message) + "\n"); } catch { /* read-only */ }
};

let nextId = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ id, method, params });
});
let cancelled = null;
let sessions = 0;
let model = "devstral-small";

const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const configOptions = () => [{
  id: "model-select", name: "Model", category: "model", type: "select", currentValue: model,
  options: [{ group: "mistral", name: "Mistral", options: [
    { value: "devstral-small", name: "Devstral Small" },
    { value: "devstral-medium", name: "Devstral Medium" },
  ] }],
}];

async function prompt(id, params) {
  const sessionId = params.sessionId;
  const text = params.prompt.map((b) => b.text ?? "").join("");
  const last = text.trim().split("\n").at(-1);
  if (last === "die") {
    process.stderr.write("boom\n");
    process.exit(3);
  }
  if (last.startsWith("shell: ")) {
    const run = spawnSync("sh", ["-c", last.slice(7)], { encoding: "utf8" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: run.stdout + run.stderr } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (last === "echo") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (last === "tools") {
    const toolCall = { toolCallId: "t1", title: "ls -la", kind: "execute", status: "pending", rawInput: { command: "ls -la" } };
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", {
      sessionId, toolCall,
      options: [
        { optionId: "yes-always", name: "Always", kind: "allow_always" },
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    log({ permission: answer });
    update(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file-a\nfile-b" } }],
    });
    update(sessionId, {
      sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit notes.txt", kind: "edit", status: "completed",
      locations: [{ path: "/w/notes.txt", line: 3 }],
      content: [{ type: "diff", path: "/w/notes.txt", oldText: "a", newText: "a\nb" }],
    });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (last === "slow") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t9", title: "sleep 100", kind: "execute", status: "in_progress" });
    await new Promise((resolve) => { cancelled = resolve; });
    return send({ id, result: { stopReason: "cancelled" } });
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
  send({ id, result: { stopReason: "end_turn" } });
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
    const message = JSON.parse(line);
    log(message);
    if (message.method === undefined) {
      waiting.get(message.id)?.(message.result);
      waiting.delete(message.id);
      continue;
    }
    const { id, method, params } = message;
    switch (method) {
      case "initialize":
        process.stdout.write("vibe: some log line that is not JSON\n");
        send({ id, result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: process.env.FAKE_ACP_LOAD === "1", promptCapabilities: { image: false } },
          agentInfo: { name: "fake", version: "9.9" },
          authMethods: [],
        } });
        break;
      case "session/new":
        if (process.env.FAKE_ACP_AUTH === "1") {
          send({ id, error: { code: -32000, message: "Authentication required" } });
          break;
        }
        sessions++;
        send({ id, result: {
          sessionId: `s${sessions}`,
          ...(modelsMode === "models" ? { models: {
            currentModelId: model,
            availableModels: [{ modelId: "devstral-small", name: "Devstral Small" }, { modelId: "devstral-medium", name: "Devstral Medium" }],
          } } : {}),
          ...(modelsMode === "config" ? { configOptions: configOptions() } : {}),
        } });
        break;
      case "session/load":
        // Replays the session first, as ACP agents do.
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "(replayed)" } });
        send({ id, result: {} });
        break;
      case "session/set_model":
        model = params.modelId;
        send({ id, result: {} });
        break;
      case "session/set_config_option":
        model = params.value;
        send({ id, result: { configOptions: configOptions() } });
        break;
      case "session/prompt":
        void prompt(id, params);
        break;
      case "session/cancel":
        cancelled?.();
        break;
      default:
        if (id !== undefined) send({ id, error: { code: -32601, message: `no ${method}` } });
    }
  }
});
