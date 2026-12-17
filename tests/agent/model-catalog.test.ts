/** parseCatalog: what a settings provider's `/models` answer becomes. */
import test from "node:test";
import assert from "node:assert/strict";
import { findCatalogModel, parseCatalog } from "../../src/agent/providers/model-catalog.js";

const chat = { completion_chat: true, function_calling: true };

/** Shaped like Mistral's answer: every alias is an entry of its own. */
const MISTRAL = {
  object: "list",
  data: [
    { id: "codestral-2508", name: "codestral-2508", aliases: ["codestral-latest", "mistral-code-latest"], capabilities: { ...chat, reasoning: false, vision: false }, max_context_length: 256000, reasoning_efforts: null, deprecation: null },
    { id: "codestral-latest", name: "codestral-2508", aliases: ["codestral-2508", "mistral-code-latest"], capabilities: { ...chat, reasoning: false, vision: false }, max_context_length: 256000, deprecation: null },
    { id: "mistral-code-latest", name: "codestral-2508", aliases: ["codestral-2508", "codestral-latest"], capabilities: { ...chat, reasoning: false, vision: false }, max_context_length: 256000, deprecation: null },
    // An alias listed before the model it names: the model keeps its own id.
    { id: "mistral-medium", name: "mistral-medium-latest", aliases: ["mistral-medium-latest", "mistral-medium-3"], capabilities: { ...chat, reasoning: true, vision: true }, max_context_length: 262144, reasoning_efforts: ["none", "high"], deprecation: null },
    { id: "mistral-medium-latest", name: "mistral-medium-latest", aliases: ["mistral-medium", "mistral-medium-3"], capabilities: { ...chat, reasoning: true, vision: true }, max_context_length: 262144, reasoning_efforts: ["none", "high"], deprecation: null },
    { id: "deepseek-v4-1-flash-1017", name: "deepseek-v4-1-flash-1017", aliases: [], capabilities: { ...chat, reasoning: true, vision: true }, max_context_length: 1048576, reasoning_efforts: ["none", "low", "high", "xhigh", "max"], deprecation: null },
    // Not for ash: no chat, no tools, or on its way out.
    { id: "mistral-embed", name: "mistral-embed", aliases: [], capabilities: { completion_chat: false, function_calling: false }, deprecation: null },
    { id: "mistral-ocr-latest", name: "Mistral OCR", aliases: [], capabilities: { completion_chat: false, function_calling: true }, deprecation: null },
    { id: "voxtral-mini-2602", name: "Voxtral Mini", aliases: [], capabilities: chat, deprecation: "2027-02-28T12:00:00Z" },
  ],
};

test("Mistral: one entry per model, aliases joined, the rest left out", () => {
  const models = parseCatalog(MISTRAL);
  assert.deepEqual(models.map((m) => m.id), ["codestral-2508", "mistral-medium-latest", "deepseek-v4-1-flash-1017"]);
  assert.deepEqual(models[0]!.aliases, ["codestral-latest", "mistral-code-latest"]);
  assert.deepEqual(models[1]!.aliases.sort(), ["mistral-medium", "mistral-medium-3"]);
});

test("Mistral: context, images and thinking levels come from the API", () => {
  const [codestral, medium, deepseek] = parseCatalog(MISTRAL);
  assert.deepEqual(codestral, {
    id: "codestral-2508",
    aliases: ["codestral-latest", "mistral-code-latest"],
    reasoning: false,
    contextWindow: 256000,
    modalities: ["text"],
  });
  // "none" is ash's "off".
  assert.deepEqual(medium!.reasoningLevels, ["off", "high"]);
  assert.deepEqual(medium!.modalities, ["text", "image"]);
  assert.deepEqual(deepseek!.reasoningLevels, ["off", "low", "high", "xhigh", "max"]);
  assert.equal(deepseek!.contextWindow, 1048576);
});

test("a server that says nothing about its models keeps them all", () => {
  const models = parseCatalog({
    data: [
      { id: "swift-1.5", object: "model", meta: { n_ctx: 131072 } },
      { id: "qwen", max_model_len: 32768 },
      { id: "plain" },
      { object: "model" },
    ],
  });
  assert.deepEqual(models, [
    { id: "swift-1.5", aliases: [], contextWindow: 131072 },
    { id: "qwen", aliases: [], contextWindow: 32768 },
    { id: "plain", aliases: [] },
  ]);
});

test("an answer without a list gives no models", () => {
  assert.deepEqual(parseCatalog({ error: "unauthorized" }), []);
  assert.deepEqual(parseCatalog(null), []);
});

test("findCatalogModel finds a model by an alias", () => {
  const models = parseCatalog(MISTRAL);
  assert.equal(findCatalogModel(models, "codestral-latest")?.id, "codestral-2508");
  assert.equal(findCatalogModel(models, "mistral-medium-latest")?.id, "mistral-medium-latest");
  assert.equal(findCatalogModel(models, "gone"), undefined);
});
