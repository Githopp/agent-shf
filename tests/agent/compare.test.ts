import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Set before importing anything of src: the config dir (and with it the
// conversations folder) is resolved at module load, and it must be a temp
// dir, never the user's home.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-compare-test-"));
process.env.AGENT_SH_HOME = HOME;

const { AgentLoop } = await import("../../src/agent/agent-loop.js");
const { EventBus } = await import("../../src/core/event-bus.js");
const { HandlerRegistry } = await import("../../src/utils/handler-registry.js");
const store = await import("../../src/agent/conversation-store.js");

type LlmClient = import("../../src/agent/llm-client.js").LlmClient;
type Model = import("../../src/agent/host-types.js").Model;
type ModelEndpoint = import("../../src/agent/host-types.js").ModelEndpoint;
type ToolDefinition = import("../../src/agent/types.js").ToolDefinition;
type EventBusT = InstanceType<typeof EventBus>;

type Reply = string | Error | { content: string; hold?: Promise<void>; toolCalls?: any[]; holdAfterFirstChunk?: Promise<void> };

interface HarnessOptions {
  models?: Model[];
  endpoints?: Record<string, ModelEndpoint | undefined>;
  settings?: Record<string, unknown>;
  forkThrows?: Error;
  queryContext?: () => string;
  cwd?: string;
  saveConversations?: boolean;
}

function harness(respond?: (request: any, client: string) => Reply, options: HarnessOptions = {}) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: Array<{ client: string; request: any }> = [];
  const forks: Array<{ client: string; overrides: Record<string, unknown> }> = [];
  const reconfigures: Array<{ client: string; config: Record<string, unknown> }> = [];
  let queryContextCalls = 0;
  const queryContextOptions: unknown[] = [];
  let forkCount = 0;
  handlers.define("cwd", () => options.cwd ?? process.cwd());
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("query-context:build", (submit: unknown) => {
    queryContextCalls++;
    queryContextOptions.push(submit);
    return options.queryContext ? options.queryContext() : "";
  });
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({
    get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off", ...(options.settings ?? {}) }),
  }));
  handlers.define("agent:get-models", () => options.models ?? []);
  handlers.define("agent:resolve-endpoint", ({ provider, id }: { provider: string; id: string }) =>
    (options.endpoints ?? {})[`${provider}:${id}`]);

  // One scripted client per host: main's, and one per fork. Requests land in
  // `requests` tagged with the client, so tests tell the two agents apart.
  // No request here ever reaches a real model or the network.
  const makeClient = (tag: string, config: Record<string, unknown>): LlmClient => {
    const client = {
      model: config.model,
      fork(overrides: Record<string, unknown>) {
        if (options.forkThrows) throw options.forkThrows;
        forks.push({ client: tag, overrides: structuredClone(overrides) });
        return makeClient(`fork${++forkCount}`, { ...config, ...overrides });
      },
      reconfigure(c: Record<string, unknown>) {
        reconfigures.push({ client: tag, config: structuredClone(c) });
      },
      async stream(request: any) {
        requests.push({ client: tag, request: structuredClone({ ...request, signal: undefined }) });
        const reply = respond ? respond(request, tag) : "answer";
        if (reply instanceof Error) throw reply;
        const content = typeof reply === "string" ? reply : reply.content;
        const hold = typeof reply === "string" ? undefined : reply.hold;
        const toolCalls = typeof reply === "string" ? undefined : reply.toolCalls;
        const holdAfter = typeof reply === "string" ? undefined : reply.holdAfterFirstChunk;
        return (async function* () {
          if (hold) await hold;
          yield { choices: [{ delta: { content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }] };
          if (holdAfter) await holdAfter;
          yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        })();
      },
    };
    return client as unknown as LlmClient;
  };

  const llmClient = makeClient("main", { model: "main-model", apiKey: "main-key", baseURL: "https://main.example" });
  const loop = new AgentLoop({
    handlers,
    bus,
    llmClient,
    ambientContext: false,
    initialModel: { id: "main-model", provider: "p1" },
    ...(options.saveConversations ? { saveConversations: true } : {}),
  });
  loop.wire();
  return {
    loop, bus, requests, forks, reconfigures,
    queryContextCalls: () => queryContextCalls,
    queryContextOptions: () => queryContextOptions,
  };
}

const lastUser = (request: any): string => {
  const users = request.messages.filter((m: any) => m.role === "user");
  return String(users.at(-1)?.content ?? "");
};

/** The typed text of the last user message (wrappers stripped to the last line). */
const typedText = (request: any): string => lastUser(request).split("\n").at(-1) ?? "";

const userTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content).split("\n").at(-1) ?? "");

const assistantTexts = (request: any): string[] =>
  request.messages.filter((m: any) => m.role === "assistant").map((m: any) => String(m.content));

const toolNames = (request: any): string[] => (request.tools ?? []).map((t: any) => t.function.name);

const quests = (bus: EventBusT) => bus.emitPipe("agent:get-quests", { quests: [] }).quests;
const prompts = (bus: EventBusT) => bus.emitPipe("agent:get-prompts", { prompts: [] }).prompts;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface CompareEvents {
  started: Array<{ bus: EventBusT; id: string; provider: string }>;
  done: Array<{ error?: string }>;
}

function compareEvents(bus: EventBusT): CompareEvents {
  const started: CompareEvents["started"] = [];
  const done: CompareEvents["done"] = [];
  bus.on("agent:compare-started", (e) => started.push(e));
  bus.on("agent:compare-done", (e) => done.push(e));
  return { started, done };
}

/** The first agent's processing-done count. */
function processingDone(bus: EventBusT): () => number {
  let count = 0;
  bus.on("agent:processing-done", () => count++);
  return () => count;
}

/** The first agent's ui:error and agent:error messages. */
function errors(bus: EventBusT): { ui: string[]; agent: string[] } {
  const ui: string[] = [];
  const agent: string[] = [];
  bus.on("ui:error", (e) => ui.push(e.message));
  bus.on("agent:error", (e) => agent.push(e.message));
  return { ui, agent };
}

interface Submit {
  query: string;
  compare?: { id: string; provider: string };
  readOnly?: boolean;
  terminalOnly?: boolean;
  jail?: boolean;
  thinking?: string;
  agent?: string;
  history?: boolean;
}

/** Submit a question and wait for the first agent's turn to end. */
async function submit(bus: EventBusT, mainDone: () => number, payload: Submit): Promise<void> {
  const before = mainDone();
  bus.emit("agent:submit", payload);
  await until(() => mainDone() > before, "the first agent's turn");
}

const MODELS: Model[] = [
  { id: "main-model", provider: "p1" },
  { id: "m2", provider: "p2" },
];
const ENDPOINTS: Record<string, ModelEndpoint> = {
  "p1:main-model": { apiKey: "key-1", baseURL: "https://one.example" },
  "p2:m2": { apiKey: "key-2", baseURL: "https://two.example" },
};
const COMPARE = { id: "m2", provider: "p2" };
/** Answers tagged by which agent was asked. */
const tagged = (req: any, tag: string): string => `${tag === "main" ? "main" : "cmp"}:${typedText(req)}`;

test("a compare question asks both agents the same thing; the second is not a quest", async () => {
  const { loop, bus, requests, queryContextCalls } = harness(tagged, {
    models: MODELS,
    endpoints: ENDPOINTS,
    queryContext: () => "SHELL EVENTS",
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const childResponses: string[] = [];
  bus.on("agent:compare-started", ({ bus: childBus }) => {
    childBus.on("agent:response-done", ({ response }) => childResponses.push(response));
  });

  await submit(bus, mainDone, { query: "hello", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  // query-context:build ran once, for the first agent — it marks shell
  // commands as seen, so the second agent must not run it again.
  assert.equal(queryContextCalls(), 1);
  const mainReq = requests.find((r) => r.client === "main")!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  // The same user message text, query context included.
  assert.equal(lastUser(compareReq), lastUser(mainReq));
  assert.match(lastUser(compareReq), /<query_context>\nSHELL EVENTS\n<\/query_context>\n\nhello/);
  // The same base system prompt; the second agent's adds its read-only section.
  const mainSys = String(mainReq.messages[0].content);
  const compareSys = String(compareReq.messages[0].content);
  assert.ok(compareSys.startsWith(mainSys), "the same base system prompt");
  assert.match(compareSys, /# Read-only mode/);
  // compare-started carried the child host's own bus, and the answer ran on it.
  assert.equal(events.started.length, 1);
  assert.notEqual(events.started[0]!.bus, bus);
  assert.equal(events.started[0]!.id, "m2");
  assert.equal(events.started[0]!.provider, "p2");
  assert.deepEqual(childResponses, ["cmp:hello"]);
  assert.equal(events.done[0]!.error, undefined);
  // The first agent ran exactly as without compare.
  assert.equal(requests.filter((r) => r.client === "main").length, 1);
  assert.deepEqual(prompts(bus).map((p) => p.text), ["hello"]);
  assert.deepEqual(loop.snapshot().messages.map((m) => m.role), ["user", "assistant"]);
  // The second agent is not a quest, not in the prompts, not in the conversation.
  assert.deepEqual(quests(bus).map((q) => q.id), ["main"]);
  await loop.dispose();
});

test("ash passes the conversation identity and history choice to query-context:build", async () => {
  const { loop, bus, queryContextOptions } = harness(() => "answer", {
    models: MODELS,
    endpoints: ENDPOINTS,
  });
  const mainDone = processingDone(bus);
  await submit(bus, mainDone, { query: "q", agent: "orchestrator", history: false });
  assert.deepEqual(queryContextOptions(), [{
    terminalOnly: false,
    agent: "orchestrator",
    history: false,
  }]);
  await loop.dispose();
});

test("the second agent starts from a copy of the conversation and then keeps its own", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "first" });
  await submit(bus, mainDone, { query: "second", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  await submit(bus, mainDone, { query: "third", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");

  const compareReqs = requests.filter((r) => r.client !== "main").map((r) => r.request);
  assert.equal(compareReqs.length, 2);
  // The first compare question: a copy of main's conversation before it.
  assert.deepEqual(userTexts(compareReqs[0]), ["first", "second"]);
  assert.deepEqual(assistantTexts(compareReqs[0]), ["main:first"]);
  // The second compare question: its own history — its own first answer, not
  // the first agent's answer to the same question.
  assert.deepEqual(userTexts(compareReqs[1]), ["first", "second", "third"]);
  assert.deepEqual(assistantTexts(compareReqs[1]), ["main:first", "cmp:second"]);
  assert.equal(events.started.length, 2);
  assert.equal(events.started[0]!.bus, events.started[1]!.bus, "the same host serves both answers");
  await loop.dispose();
});

test("a pending sidequest summary in front of the first agent's message goes to the second too", async () => {
  const { loop, bus, requests } = harness((req, tag) => {
    if (lastUser(req).startsWith("Sum up this sidequest")) return "SIDE SUMMARY";
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const switched: string[] = [];
  bus.on("agent:quest-switched", (e) => switched.push(e.id));

  await submit(bus, mainDone, { query: "first" });
  const p1 = prompts(bus)[0]!.id;
  bus.emit("agent:quest-start", { fromPromptId: p1 });
  await until(() => switched.length === 1, "the quest start");
  bus.emit("agent:quest-switch", { id: "main", summary: true });
  await until(() => switched.length === 2, "the switch back with its summary");

  await submit(bus, mainDone, { query: "second", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  const mainReq = requests.filter((r) => r.client === "main").at(-1)!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  assert.ok(lastUser(mainReq).startsWith("<sidequest_summary>\nSIDE SUMMARY\n</sidequest_summary>"));
  assert.equal(lastUser(compareReq), lastUser(mainReq), "the same text, summary included");
  await loop.dispose();
});

test("the second agent runs on its own provider's endpoint without touching the first client", async () => {
  const { loop, bus, requests, forks, reconfigures } = harness(tagged, {
    models: [
      { id: "main-model", provider: "p1" },
      { id: "m2", provider: "p2", reasoningLevels: ["off", "low"] },
    ],
    endpoints: {
      "p1:main-model": { apiKey: "key-1", baseURL: "https://one.example", buildReasoningParams: (l: string) => ({ effort1: l }) },
      "p2:m2": {
        apiKey: "key-2",
        baseURL: "https://two.example",
        buildReasoningParams: (l: string) => ({ effort2: l }),
        buildRequestHeaders: () => ({ "X-Compare": "two" }),
      },
    },
    settings: { thinkingLevel: "high", providers: { p2: { requestBody: { extra: 1 } } } },
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  // The fork carried the second provider's key, base URL and requestBody.
  assert.equal(forks.length, 1);
  assert.deepEqual(forks[0]!.overrides, {
    apiKey: "key-2",
    baseURL: "https://two.example",
    requestBody: { extra: 1 },
    model: "m2",
  });
  assert.deepEqual(reconfigures, [], "the first agent's client was never reconfigured");
  const mainReq = requests.find((r) => r.client === "main")!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  assert.equal(mainReq.model, "main-model");
  assert.equal(compareReq.model, "m2");
  // The thinking level the first run uses, fitted to each model and built by
  // each model's own endpoint.
  assert.equal(mainReq.effort1, "high", "undeclared levels keep the preference");
  assert.equal(compareReq.effort2, "low", "fitted to the second model's declared levels");
  // Request headers from the second endpoint, as for sides.
  assert.deepEqual(compareReq.headers, { "X-Compare": "two" });
  assert.equal(mainReq.headers, undefined);
  await loop.dispose();
});

test("a second provider without an address or a requestBody of its own gets none of the first one's", async () => {
  const { loop, bus, forks } = harness(tagged, {
    models: MODELS,
    endpoints: { ...ENDPOINTS, "p2:m2": { apiKey: "key-2" } },
    settings: { providers: { p1: { requestBody: { first: 1 } } } },
  });
  const events = compareEvents(bus);
  await submit(bus, processingDone(bus), { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  // Present and undefined: a missing field would leave the first agent's in
  // the fork, and send key-2 to the first provider's address.
  const { overrides } = forks[0]!;
  assert.ok("baseURL" in overrides && "requestBody" in overrides);
  assert.equal(overrides.baseURL, undefined);
  assert.equal(overrides.requestBody, undefined);
  assert.equal(overrides.apiKey, "key-2");
  await loop.dispose();
});

test("a changed folder or key gives the second agent a new host, with the conversation it had", async () => {
  const options = { models: MODELS, endpoints: { ...ENDPOINTS }, cwd: os.tmpdir() };
  const { loop, bus, requests, forks } = harness(tagged, options);
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const ask = async (query: string) => {
    const before = events.done.length;
    await submit(bus, mainDone, { query, compare: COMPARE });
    await until(() => events.done.length > before, `the compare done of ${query}`);
  };

  await ask("one");
  await ask("two");
  assert.equal(forks.length, 1, "nothing changed: the same host");
  options.cwd = HOME;
  await ask("three");
  assert.equal(forks.length, 2, "another folder");
  options.endpoints["p2:m2"] = { apiKey: "key-new", baseURL: "https://two.example" };
  await ask("four");
  assert.equal(forks.length, 3, "another key");
  assert.equal(forks[2]!.overrides.apiKey, "key-new");
  assert.deepEqual(userTexts(requests.filter((r) => r.client !== "main").at(-1)!.request), ["one", "two", "three", "four"]);
  await loop.dispose();
});

test("the run's own thinking level goes to both agents, fitted per model", async () => {
  const { loop, bus, requests } = harness(tagged, {
    models: [
      { id: "main-model", provider: "p1" },
      { id: "m2", provider: "p2", reasoningLevels: ["off", "low"] },
    ],
    endpoints: {
      "p1:main-model": { apiKey: "key-1", buildReasoningParams: (l: string) => ({ effort1: l }) },
      "p2:m2": { apiKey: "key-2", buildReasoningParams: (l: string) => ({ effort2: l }) },
    },
    settings: { thinkingLevel: "high" },
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "q", thinking: "minimal", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  const mainReq = requests.find((r) => r.client === "main")!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  assert.equal(mainReq.effort1, "minimal", "the run's own level, not the preference");
  assert.equal(compareReq.effort2, "low", "the same level fitted to the second model's levels");
  await loop.dispose();
});

test("the next question naming another model keeps the second agent's conversation", async () => {
  const { loop, bus, requests, forks } = harness(tagged, {
    models: [...MODELS, { id: "m3", provider: "p3" }],
    endpoints: { ...ENDPOINTS, "p3:m3": { apiKey: "key-3", baseURL: "https://three.example" } },
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  await submit(bus, mainDone, { query: "two", compare: { id: "m3", provider: "p3" } });
  await until(() => events.done.length === 2, "compare done 2");

  // A new host for the new model — its client and endpoint are fixed at creation.
  assert.equal(forks.length, 2);
  assert.equal(forks[1]!.overrides.model, "m3");
  assert.equal(events.started.length, 2);
  assert.notEqual(events.started[0]!.bus, events.started[1]!.bus);
  assert.equal(events.started[1]!.id, "m3");
  // The conversation went on: the second answer holds the first one's.
  const compareReqs = requests.filter((r) => r.client !== "main").map((r) => r.request);
  assert.equal(compareReqs[1]!.model, "m3");
  assert.deepEqual(userTexts(compareReqs[1]), ["one", "two"]);
  assert.deepEqual(assistantTexts(compareReqs[1]), ["cmp:one"]);
  await loop.dispose();
});

test("the second agent is read-only, and its suggest_command stages nothing", async () => {
  const { loop, bus, requests } = harness((req, tag) => {
    if (tag === "main") return tagged(req, tag);
    if (req.messages.at(-1)?.role === "tool") return "cmp:after tool";
    if (typedText(req) === "q") {
      return {
        content: "",
        toolCalls: [{ index: 0, id: "c1", type: "function", function: { name: "suggest_command", arguments: '{"command":"ls -la"}' } }],
      };
    }
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const queued: string[] = [];
  bus.on("shell:queue-command", (e) => queued.push(e.command));

  const suggest: ToolDefinition = {
    name: "suggest_command",
    description: "Stage a shell command at the user's prompt. (test version)",
    input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    execute: async () => ({ content: "main staged it", exitCode: 0, isError: false }),
  };
  loop.registerTool(suggest);
  loop.registerTool({ name: "read", description: "read", input_schema: {}, execute: async () => ({ content: "r", exitCode: 0, isError: false }) });
  loop.registerTool({ name: "write", description: "write", input_schema: {}, modifiesFiles: true, execute: async () => ({ content: "w", exitCode: 0, isError: false }) });

  // The submit says nothing about read-only: the second agent is read-only anyway.
  await submit(bus, mainDone, { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");

  const mainReq = requests.find((r) => r.client === "main")!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  assert.deepEqual(toolNames(mainReq).sort(), ["read", "suggest_command", "write"], "the first agent keeps its tools");
  assert.deepEqual(toolNames(compareReq).sort(), ["read", "suggest_command"], "read-only tools plus suggest_command");
  const clone = compareReq.tools.find((t: any) => t.function.name === "suggest_command");
  assert.equal(clone.function.description, suggest.description, "the same description");
  assert.deepEqual(clone.function.parameters, suggest.input_schema, "the same schema");
  // The call ran on the child host and staged nothing on the first agent's bus.
  assert.deepEqual(queued, []);
  const afterTool = requests.filter((r) => r.client !== "main").map((r) => r.request).at(-1)!;
  const toolMsg = afterTool.messages.find((m: any) => m.role === "tool");
  assert.equal(String(toolMsg.content), "Shown to the user as a suggestion: ls -la");
  assert.equal(events.done[0]!.error, undefined);

  // Terminal-only submit: suggest_command is the second agent's only tool.
  await submit(bus, mainDone, { query: "t", terminalOnly: true, compare: COMPARE });
  await until(() => events.done.length === 2, "the terminal-only compare done");
  const terminalReq = requests.filter((r) => r.client !== "main").map((r) => r.request).at(-1)!;
  assert.deepEqual(toolNames(terminalReq), ["suggest_command"]);
  await loop.dispose();
});

test("agent:cancel-request stops the second agent when the first is already done", async () => {
  const gate = deferred();
  const { loop, bus } = harness((req, tag) => {
    if (tag !== "main") return { content: "cmp answer", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "q", compare: COMPARE });
  await until(() => events.started.length === 1, "compare started");
  assert.equal(mainDone(), 1, "the first agent is done; only the second still runs");
  bus.emit("agent:cancel-request", {});
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, "cancelled");
  gate.resolve();

  // A cancel is not a drop: the next compare question goes on with the agent.
  await submit(bus, mainDone, { query: "q2", compare: COMPARE });
  await until(() => events.done.length === 2, "the next compare done");
  assert.equal(events.started.length, 2);
  assert.equal(events.done[1]!.error, undefined);
  await loop.dispose();
});

test("agent:compare-end cancels the running answer; the next compare starts fresh", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((req, tag) => {
    if (tag !== "main" && typedText(req) === "one") return { content: "cmp:one", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.started.length === 1, "compare started");
  bus.emit("agent:compare-end", {});
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done[0]!.error, "cancelled");
  gate.resolve();

  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 2, "the second compare done");
  assert.equal(events.started.length, 2);
  assert.notEqual(events.started[0]!.bus, events.started[1]!.bus, "a new host, a new bus");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  // Fresh from the conversation as it is then — main's answer, not the
  // cancelled compare answer.
  assert.deepEqual(userTexts(compareReq), ["one", "two"]);
  assert.deepEqual(assistantTexts(compareReq), ["main:one"]);
  assert.equal(events.done[1]!.error, undefined);
  await loop.dispose();
});

test("a question without compare drops the second agent", async () => {
  const gate = deferred();
  const { loop, bus } = harness((req, tag) => {
    if (tag !== "main") return { content: "cmp answer", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.started.length === 1, "compare started");
  await submit(bus, mainDone, { query: "two" });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done[0]!.error, "cancelled", "the running answer was cancelled");
  assert.equal(events.started.length, 1, "no second agent for a question without compare");
  gate.resolve();
  await loop.dispose();
});

test("a reset right before a compare submit in the same tick gives both a fresh conversation", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one" });
  bus.emit("agent:reset-session", {});
  bus.emit("agent:submit", { query: "two", compare: COMPARE });
  await until(() => mainDone() === 2 && events.done.length === 1, "both turns");

  const mainReq = requests.filter((r) => r.client === "main").at(-1)!.request;
  const compareReq = requests.find((r) => r.client !== "main")!.request;
  assert.deepEqual(userTexts(mainReq), ["two"], "the first agent's conversation is fresh");
  assert.deepEqual(userTexts(compareReq), ["two"], "the second agent starts from the fresh conversation");
  await loop.dispose();
});

test("a rewind drops the second agent", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");
  const [, p2] = prompts(bus);
  bus.emit("agent:rewind", { id: p2!.id });

  await submit(bus, mainDone, { query: "three", compare: COMPARE });
  await until(() => events.done.length === 3, "compare done 3");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  // Fresh from the rewound conversation — not the dropped agent's messages.
  assert.deepEqual(userTexts(compareReq), ["one", "three"]);
  assert.deepEqual(assistantTexts(compareReq), ["main:one"]);
  assert.notEqual(events.started[1]!.bus, events.started[2]!.bus, "a new host after the drop");
  await loop.dispose();
});

test("a restore drops the second agent", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");
  loop.restore(loop.snapshot());

  await submit(bus, mainDone, { query: "three", compare: COMPARE });
  await until(() => events.done.length === 3, "compare done 3");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  assert.deepEqual(assistantTexts(compareReq), ["main:one", "main:two"], "the restored conversation, not the dropped agent's messages");
  assert.notEqual(events.started[1]!.bus, events.started[2]!.bus);
  await loop.dispose();
});

test("a quest start drops the second agent", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  const p1 = prompts(bus)[0]!.id;
  bus.emit("agent:quest-start", { fromPromptId: p1 });
  await until(() => quests(bus).some((q) => q.id !== "main" && q.active), "the quest start");

  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  assert.deepEqual(assistantTexts(compareReq), ["main:one"], "the conversation as it is then, not the dropped agent's messages");
  assert.notEqual(events.started[0]!.bus, events.started[1]!.bus);
  await loop.dispose();
});

test("a quest switch drops the second agent", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const switched: string[] = [];
  bus.on("agent:quest-switched", (e) => switched.push(e.id));

  await submit(bus, mainDone, { query: "one" });
  const p1 = prompts(bus)[0]!.id;
  bus.emit("agent:quest-start", { fromPromptId: p1 });
  await until(() => switched.length === 1, "the quest start");
  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  bus.emit("agent:quest-switch", { id: "main" });
  await until(() => switched.length === 2, "the switch back");

  await submit(bus, mainDone, { query: "three", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  assert.deepEqual(userTexts(compareReq), ["one", "three"]);
  assert.deepEqual(assistantTexts(compareReq), ["main:one"], "main's conversation after the switch, not the dropped agent's messages");
  assert.notEqual(events.started[0]!.bus, events.started[1]!.bus);
  await loop.dispose();
});

test("a resumed conversation drops the second agent", async () => {
  const folder = fs.mkdtempSync(path.join(HOME, "proj-"));
  const { loop, bus, requests } = harness(tagged, {
    models: MODELS,
    endpoints: ENDPOINTS,
    cwd: folder,
    saveConversations: true,
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const resumed: string[] = [];
  bus.on("agent:conversation-resumed", (e) => resumed.push(e.id));

  await submit(bus, mainDone, { query: "one", compare: COMPARE });
  await until(() => events.done.length === 1, "compare done 1");
  await submit(bus, mainDone, { query: "two", compare: COMPARE });
  await until(() => events.done.length === 2, "compare done 2");
  const saved = store.listConversations(folder);
  assert.equal(saved.length, 1);
  bus.emit("agent:resume-conversation", { id: saved[0]!.id });
  await until(() => resumed.length === 1, "the resume");

  await submit(bus, mainDone, { query: "three", compare: COMPARE });
  await until(() => events.done.length === 3, "compare done 3");
  const compareReq = requests.filter((r) => r.client !== "main").at(-1)!.request;
  assert.deepEqual(assistantTexts(compareReq), ["main:one", "main:two"], "the resumed conversation, not the dropped agent's messages");
  assert.notEqual(events.started[1]!.bus, events.started[2]!.bus);
  await loop.dispose();
});

test("disposing the loop cancels the running compare answer with exactly one done", async () => {
  const gate = deferred();
  const { loop, bus } = harness((req, tag) => {
    if (tag !== "main") return { content: "cmp answer", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);

  bus.emit("agent:submit", { query: "q", compare: COMPARE });
  await until(() => events.started.length === 1, "compare started");
  const disposed = loop.dispose();
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, "cancelled");
  gate.resolve();
  await disposed;
});

test("an unknown compare model: exactly one done with an error, the first agent unaffected", async () => {
  const { loop, bus, requests } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const errs = errors(bus);

  await submit(bus, mainDone, { query: "q", compare: { id: "nope", provider: "pX" } });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.match(events.done[0]!.error ?? "", /Unknown model: pX:nope/);
  assert.equal(events.started.length, 0, "no compare-started when it could not start");
  // The first agent ran exactly as without compare, and the failure never
  // reached its bus.
  assert.equal(requests.filter((r) => r.client === "main").length, 1);
  assert.deepEqual(prompts(bus).map((p) => p.text), ["q"]);
  assert.deepEqual(errs.ui, []);
  assert.deepEqual(errs.agent, []);
  await loop.dispose();
});

test("a compare model without an endpoint: exactly one done with an error", async () => {
  const { loop, bus, requests } = harness(tagged, {
    models: MODELS,
    endpoints: { "p1:main-model": ENDPOINTS["p1:main-model"] },
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const errs = errors(bus);

  await submit(bus, mainDone, { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1);
  assert.match(events.done[0]!.error ?? "", /No endpoint configured for p2:m2/);
  assert.equal(events.started.length, 0);
  assert.equal(requests.filter((r) => r.client === "main").length, 1);
  assert.deepEqual(errs.ui, []);
  assert.deepEqual(errs.agent, []);
  await loop.dispose();
});

test("the child host failing to create: exactly one done, and the failure stays off the first agent's bus", async () => {
  const { loop, bus, requests } = harness(tagged, {
    models: MODELS,
    endpoints: ENDPOINTS,
    forkThrows: new Error("no child host"),
  });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const errs = errors(bus);

  await submit(bus, mainDone, { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1);
  assert.match(events.done[0]!.error ?? "", /no child host/);
  assert.equal(events.started.length, 0);
  assert.equal(requests.filter((r) => r.client === "main").length, 1, "the first agent answered");
  assert.deepEqual(errs.ui, []);
  assert.deepEqual(errs.agent, []);
  await loop.dispose();
});

test("a question refused while a summary is written: exactly one done, without an error", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((req, tag) => {
    if (lastUser(req).startsWith("Sum up this sidequest")) return { content: "S", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);
  const mainDone = processingDone(bus);
  const errs = errors(bus);
  const switched: string[] = [];
  bus.on("agent:quest-switched", (e) => switched.push(e.id));

  await submit(bus, mainDone, { query: "first" });
  const p1 = prompts(bus)[0]!.id;
  bus.emit("agent:quest-start", { fromPromptId: p1 });
  await until(() => switched.length === 1, "the quest start");
  bus.emit("agent:quest-switch", { id: "main", summary: true });
  await until(() => requests.some((r) => lastUser(r.request).startsWith("Sum up this sidequest")), "the summary request");

  bus.emit("agent:submit", { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, undefined, "a refused question settles without an error");
  assert.equal(events.started.length, 0);
  assert.ok(errs.ui.some((m) => /summary is being written/.test(m)), "the refusal is on the first agent's bus");
  gate.resolve();
  await until(() => switched.length === 2, "the switch completes");
  await loop.dispose();
});

test("a too broad jail refuses the question: exactly one done, without an error", async () => {
  const { loop, bus } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS, cwd: "/" });
  const events = compareEvents(bus);
  const errs = errors(bus);
  const mainDone = processingDone(bus);

  bus.emit("agent:submit", { query: "q", jail: true, compare: COMPARE });
  await until(() => events.done.length === 1 && mainDone() === 1, "the refusal");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, undefined);
  assert.equal(events.started.length, 0);
  assert.ok(errs.agent.some((m) => /Jail:/.test(m)), "the refusal is on the first agent's bus");
  await loop.dispose();
});

test("disposed while the question waits for the previous run: exactly one done, without an error", async () => {
  const gate = deferred();
  const { loop, bus, requests } = harness((req, tag) => {
    if (tag === "main" && typedText(req) === "one") return { content: "main:one", hold: gate.promise };
    return tagged(req, tag);
  }, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);

  bus.emit("agent:submit", { query: "one" });
  await until(() => requests.some((r) => r.client === "main"), "the first run");
  bus.emit("agent:submit", { query: "two", compare: COMPARE });
  const disposed = loop.dispose();
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, undefined, "a refused question settles without an error");
  assert.equal(events.started.length, 0);
  gate.resolve();
  await disposed;
});

test("a cancel before the second agent began: exactly one done with an error", async () => {
  const { loop, bus } = harness(tagged, { models: MODELS, endpoints: ENDPOINTS });
  const events = compareEvents(bus);

  bus.emit("agent:submit", { query: "q", compare: COMPARE });
  // Same tick: the handover happened, but the answer has not started yet.
  bus.emit("agent:cancel-request", {});
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.equal(events.done[0]!.error, "cancelled");
  assert.equal(events.started.length, 0);
  await loop.dispose();
});

test("the first agent failing before its context was built: exactly one done with an error", async () => {
  const { loop, bus } = harness(tagged, {
    models: MODELS,
    endpoints: ENDPOINTS,
    queryContext: () => {
      throw new Error("ctx boom");
    },
  });
  const events = compareEvents(bus);
  const errs = errors(bus);

  bus.emit("agent:submit", { query: "q", compare: COMPARE });
  await until(() => events.done.length === 1, "the compare done");
  assert.equal(events.done.length, 1, "exactly one done");
  assert.match(events.done[0]!.error ?? "", /ctx boom/);
  assert.equal(events.started.length, 0);
  assert.ok(errs.agent.some((m) => /ctx boom/.test(m)), "the first agent's own failure is on its bus");
  await loop.dispose();
});
