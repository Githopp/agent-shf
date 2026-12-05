// Loader at pi-sdk-mock-loader.mjs reroutes `@earendil-works/pi-coding-agent`
// here so the bridge and tests share this module instance. Mirrors the pi SDK
// 1.x surface pi-bridge uses: createAgentSessionServices (with an async
// modelRuntime), createAgentSessionFromServices, createAgentSessionRuntime,
// getAgentDir, SessionManager.inMemory, and the session methods below.

const MODELS = [
  { id: "stub-model", provider: "stub" },
  { id: "other-model", provider: "stub" },
  { id: "deepseek-chat", provider: "deepseek" },
];

let capturedSubscriber = null;
let queuedEvents = [];
const promptCalls = [];
const followUpCalls = [];
const abortCalls = [];
const setModelCalls = [];
const navigateCalls = [];

/** The user messages pi's fork selector lists: one per prompt() so far. */
export function __navigateCalls() {
  return navigateCalls.slice();
}

export function __reset() {
  opened.length = 0;
  disposed = 0;
  navigateCalls.length = 0;
  capturedSubscriber = null;
  queuedEvents = [];
  promptCalls.length = 0;
  followUpCalls.length = 0;
  abortCalls.length = 0;
  setModelCalls.length = 0;
  fakeSession.model = { ...MODELS[0] };
  fakeSession.thinkingLevel = "off";
}

export function __emit(event) {
  if (capturedSubscriber) {
    capturedSubscriber(event);
  } else {
    queuedEvents.push(event);
  }
}

export function __promptCalls() {
  return promptCalls.slice();
}

export function __followUpCalls() {
  return followUpCalls.slice();
}

export function __abortCalls() {
  return abortCalls.slice();
}

export function __setModelCalls() {
  return setModelCalls.slice();
}

const fakeSession = {
  subscribe(fn) {
    capturedSubscriber = fn;
    while (queuedEvents.length > 0) fn(queuedEvents.shift());
    return () => {
      if (capturedSubscriber === fn) capturedSubscriber = null;
    };
  },
  async bindExtensions() {},
  async prompt(text) {
    promptCalls.push(text);
  },
  async followUp(text) {
    followUpCalls.push(text);
  },
  async abort() {
    abortCalls.push(Date.now());
  },
  async compact() {},
  async setModel(model) {
    setModelCalls.push(model);
    this.model = model;
  },
  setThinkingLevel(level) {
    this.thinkingLevel = level;
  },
  getContextUsage() {
    return { tokens: 0, contextWindow: 100_000 };
  },
  getUserMessagesForForking() {
    return promptCalls.map((text, i) => ({ entryId: `e${i + 1}`, text }));
  },
  async navigateTree(targetId) {
    navigateCalls.push(targetId);
    const at = Number(targetId.slice(1)) - 1;
    const text = promptCalls[at];
    promptCalls.length = Math.max(0, at);
    return { cancelled: false, editorText: text };
  },
  model: { ...MODELS[0] },
  thinkingLevel: "off",
};

let disposed = 0;
const fakeRuntime = {
  session: fakeSession,
  async newSession() {},
  dispose() { disposed++; },
};

/** In-memory sessions the bridge opened, and the entries each began with. */
const opened = [];

export class SessionManager {
  constructor(entries) {
    this.entries = entries ?? [];
  }
  static inMemory(_cwd, _options, entries) {
    opened.push(entries ?? null);
    const manager = new SessionManager(entries);
    fakeSession.sessionManager = manager;
    return manager;
  }
  /** A session file's header, then one entry per prompt so far. */
  getHeader() {
    return { type: "session", version: 3, id: "stub-session", cwd: "/w" };
  }
  getEntries() {
    return [
      ...this.entries.filter((e) => e.type !== "session"),
      ...promptCalls.map((text, i) => ({ type: "message", id: `e${i + 1}`, message: { role: "user", content: text } })),
    ];
  }
}

export function parseSessionEntries(content) {
  return content.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

export function __opened() {
  return opened;
}

export function __disposed() {
  return disposed;
}

export const VERSION = "0.0.0-stub";

export function getAgentDir() {
  return "/nonexistent/pi-stub-agent";
}

let extensionFactories = [];

/** Run the inline extensions the bridge passed in, against a fake pi API:
 *  returns their before_agent_start handlers and registered tools. */
export async function __loadExtensions() {
  const handlers = [];
  const tools = [];
  const api = {
    on(event, fn) { if (event === "before_agent_start") handlers.push(fn); },
    registerTool(tool) { tools.push(tool); },
  };
  for (const ext of extensionFactories) await (typeof ext === "function" ? ext : ext.factory)(api);
  return { handlers, tools };
}

export async function createAgentSessionServices(options = {}) {
  extensionFactories = options.resourceLoaderOptions?.extensionFactories ?? [];
  return {
    modelRuntime: {
      // Async in pi 1.x — the reason pi-bridge caches the list.
      getAvailable: async () => MODELS.map((m) => ({ ...m })),
      getModel: (provider, id) => MODELS.find((m) => m.provider === provider && m.id === id),
    },
    diagnostics: [],
  };
}

export async function createAgentSessionFromServices() {
  return { session: fakeSession };
}

export async function createAgentSessionRuntime(createRuntime, opts) {
  await createRuntime({ ...opts, sessionManager: opts.sessionManager });
  return fakeRuntime;
}
