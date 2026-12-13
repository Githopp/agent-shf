// suggest_command for Claude Code run by agent-sh (see index.ts): a small MCP
// server over stdio (JSON-RPC 2.0, one message per line), started by `claude`
// from the --mcp-config agent-sh passes. It only answers: agent-sh sees the
// tool call in Claude Code's output and stages the command at your shell
// prompt. Plain Node, no packages, so it also runs in agent-sh's jail.
import { createInterface } from "node:readline";

const TOOL = {
  name: "suggest_command",
  description:
    "Stage a shell command at the user's prompt. After this response completes, the command " +
    "appears in their shell prompt, ready to edit or run with Enter. Use it whenever the user " +
    "asks for a command, and in read-only or terminal-only mode for any change they would need " +
    "to make: explain briefly, then stage the command instead of trying to run it. " +
    "Only the most recent call matters. Call with an empty string to clear.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command; multi-line commands are collapsed to one line." },
    },
    required: ["command"],
  },
};

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function answer(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-sh", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [TOOL] };
    case "tools/call": {
      if (params?.name !== TOOL.name) return { content: [{ type: "text", text: `No tool ${params?.name}.` }], isError: true };
      const command = String(params?.arguments?.command ?? "").trim().replace(/\n/g, " ");
      const text = command ? `Will place at the shell prompt: ${command}` : "Cleared pending command suggestion.";
      return { content: [{ type: "text", text }] };
    }
    default:
      return undefined;
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // Notifications (no id) need no answer.
  if (message === null || typeof message !== "object" || message.id === undefined || typeof message.method !== "string") return;
  const result = answer(message.method, message.params);
  if (result === undefined) send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  else send({ id: message.id, result });
});
