import test from "node:test";
import assert from "node:assert/strict";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";

function harness() {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  handlers.define("cwd", () => process.cwd());
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("query-context:build", () => "<shell_events>ls</shell_events>");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off" }) }));
  const llmClient = {
    model: "fake-model",
    async stream(request: any) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      return (async function* () {
        yield { choices: [{ delta: { content: `answer ${requests.length}` } }] };
        yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      })();
    },
  } as unknown as LlmClient;
  const loop = new AgentLoop({ handlers, bus, llmClient, ambientContext: false });
  loop.wire();
  return { loop, bus, requests };
}

const userTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content).split("\n").at(-1));

test("ash lists the prompts you typed and goes back to just before one", async () => {
  const { loop, bus, requests } = harness();
  await loop.run("first", { systemPrompt: "s", dynamicContext: "" });
  await loop.run("second", { systemPrompt: "s", dynamicContext: "" });
  await loop.run("third", { systemPrompt: "s", dynamicContext: "" });

  const { prompts } = bus.emitPipe("agent:get-prompts", { prompts: [] });
  assert.deepEqual(prompts.map((p) => p.text), ["first", "second", "third"], "the typed text, not the shell context");

  bus.emit("agent:rewind", { id: prompts[1]!.id });
  assert.deepEqual(bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts.map((p) => p.text), ["first"]);

  await loop.run("second, again", { systemPrompt: "s", dynamicContext: "" });
  assert.deepEqual(userTexts(requests.at(-1)), ["first", "second, again"]);
  const assistants = requests.at(-1).messages.filter((m: any) => m.role === "assistant").map((m: any) => m.content);
  assert.deepEqual(assistants, ["answer 1"], "the answers after that prompt are gone too");

  const errors: string[] = [];
  bus.on("ui:error", ({ message }) => errors.push(message));
  bus.emit("agent:rewind", { id: "no-such-prompt" });
  assert.match(errors[0] ?? "", /no longer in the conversation/);
  await loop.dispose();
});
