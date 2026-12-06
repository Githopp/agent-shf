/** Mistral sends content as typed parts, not a string: the text and thinking come out whole, no "[object Object]". */
import test from "node:test";
import assert from "node:assert/strict";
import { splitContent } from "../../src/agent/content-parts.js";
import { runSubagent } from "../../src/agent/subagent.js";
import type { LlmClient } from "../../src/agent/llm-client.js";

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

test("a plain string content is text, with no thinking", () => {
  assert.deepEqual(splitContent("The disk is fine."), { text: "The disk is fine.", thinking: "" });
});

test("text parts are joined into the text", () => {
  const content = [{ type: "text", text: "The disk " }, { type: "text", text: "is fine." }];
  assert.deepEqual(splitContent(content), { text: "The disk is fine.", thinking: "" });
});

test("a thinking part becomes the thinking, with its nested text parts joined", () => {
  const content = [{
    type: "thinking",
    thinking: [{ type: "text", text: "Let me look… " }, { type: "text", text: "at the disk." }],
  }];
  assert.deepEqual(splitContent(content), { text: "", thinking: "Let me look… at the disk." });
});

test("thinking given as a plain string is kept whole", () => {
  assert.deepEqual(splitContent([{ type: "thinking", thinking: "Let me look…" }]),
                   { text: "", thinking: "Let me look…" });
});

test("a mixed array keeps text and thinking apart, and a bare string is text", () => {
  const content = [
    { type: "thinking", thinking: [{ type: "text", text: "think " }] },
    "bare ",
    { type: "text", text: "answer" },
  ];
  assert.deepEqual(splitContent(content), { text: "bare answer", thinking: "think " });
});

test("unknown parts are ignored and never stringified", () => {
  const content = [
    { type: "image", image_url: "data:image/png;base64,AAAA" },
    { type: "text" },
    { type: "text", text: 42 },
    { type: "thinking", thinking: [{ type: "text" }, { text: 7 }] },
    42,
    null,
    ["nested"],
  ];
  assert.deepEqual(splitContent(content), { text: "", thinking: "" });
});

test("null, undefined and other shapes yield nothing", () => {
  for (const content of [null, undefined, 42, { type: "text", text: "x" }, true]) {
    assert.deepEqual(splitContent(content), { text: "", thinking: "" }, String(content));
  }
});

test("the agent loop answers with the text parts of an array content stream", async () => {
  let n = 0;
  const llmClient = {
    model: "stub",
    stream: async () => {
      n++;
      return (async function* () {
        yield { choices: [{ delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "Let me look…" }] }] } }] };
        yield { choices: [{ delta: { content: [{ type: "text", text: "The disk is fine." }, { type: "text", text: " No errors." }] } }] };
        yield { choices: [{ delta: {}, finish_reason: "stop" }] };
        yield { choices: [], usage };
      })();
    },
  } as unknown as LlmClient;

  const text = await runSubagent({ systemPrompt: "sys", task: "t", llmClient, tools: [] });
  assert.equal(n, 1);
  assert.equal(text, "The disk is fine. No errors.");
  assert.ok(!text.includes("[object Object]"), text);
});
