/** Subprocess driver for tests/agent/backend-conversation.test.ts.
 *  ash answers a query, another backend takes a turn, ash takes the next
 *  one; then the conversation is reset and a fourth query goes out.
 *  Prints what each LLM request carried, as JSON. */
import * as http from "node:http";
import { createCore } from "../../src/core/index.js";
import agentBackend from "../../src/agent/index.js";
import type { AppConfig, ExtensionContext } from "../../src/shell/host-types.js";
import type { AgentSurface } from "../../src/agent/host-types.js";

interface WireMessage {
  role: string;
  content: string;
}

/** Answers each request with "answer N" and keeps the messages it was sent. */
function startStubLlm(): Promise<{ baseURL: string; requests: WireMessage[][]; close: () => void }> {
  const requests: WireMessage[][] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "stub" }] }));
        return;
      }
      const sent = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      requests.push(sent.messages.map((m) => ({
        role: m.role,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      })));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({
        id: "a", object: "chat.completion.chunk", created: 0, model: "stub",
        choices: [{ index: 0, delta: { role: "assistant", content: `answer ${requests.length}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ baseURL: `http://127.0.0.1:${port}/v1`, requests, close: () => server.close() });
    });
  });
}

async function main() {
  const llm = await startStubLlm();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  agentBackend(ctx);
  const agent = (ctx as ExtensionContext & { agent: AgentSurface }).agent;

  agent.providers.register({
    id: "stub",
    apiKey: "stub",
    baseURL: llm.baseURL,
    models: [{ id: "stub" }],
  });
  core.bus.emit("core:extensions-loaded", { names: [] });

  // A backend that only holds the seat: start and kill do nothing.
  core.bus.emit("agent:register-backend", { name: "other", kill() {}, start: async () => {} });

  await core.activateBackend("ash");
  await new Promise((r) => setImmediate(r));

  const waiting: Array<() => void> = [];
  core.bus.on("agent:processing-done", () => waiting.shift()?.());
  const ask = (query: string) => new Promise<void>((resolve) => {
    waiting.push(resolve);
    core.bus.emit("agent:submit", { query });
  });

  await ask("first question");
  // Another backend answers in between, then ash is back.
  await core.activateBackend("other");
  await core.activateBackend("ash");
  await ask("second question");
  // A reset still starts ash's conversation over.
  core.bus.emit("agent:reset-session", {});
  await ask("third question");

  process.stdout.write(JSON.stringify({ requests: llm.requests }) + "\n");
  llm.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("driver error:", err);
  process.exit(1);
});
