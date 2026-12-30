/**
 * Internal agent backend — bus-driven and self-wiring. wire() subscribes to
 * agent:submit (run the LLM tool loop) and agent:cancel-request (abort it),
 * and the loop emits the agent:* progress/response/tool event stream.
 */
import { randomUUID } from "node:crypto";
import type { AgentRunInput, AgentRunOptions, AgentRunResult, AgentSnapshot, AgentToolDispatchInput } from "./run-contract.js";
export type { AgentRunInput, AgentRunOptions, AgentRunResult, AgentSnapshot, AgentRunMessage, AgentRunUsage, AgentToolDispatchInput, AgentToolDispatcher } from "./run-contract.js";
import type { EventBus, BusEvents } from "../core/event-bus.js";
import type { Model, ModelEndpoint } from "./host-types.js";
import { llmErrorStatus, type AgentShMessage, type LlmClient } from "./llm-client.js";
import { QuestTree, promptIdOf, promptsIn, type QuestInfo } from "./quests.js";
import { listConversations, loadConversation, saveConversation, type ConversationInfo, type SavedConversation } from "./conversation-store.js";
import type { SideHost } from "./side-quest.js";
import { CompareAgent, type CompareTicket } from "./compare.js";
import type { HandlerFunctions } from "../utils/handler-registry.js";
import { setMaxListeners } from "node:events";
import { setTimeout as waitForRetry } from "node:timers/promises";
import * as path from "node:path";
import { contentText, type AgentBackend, type ImageContent, type SkillView, type ToolDefinition, type ToolExecutionContext } from "./types.js";
import { ToolRegistry } from "./tool-registry.js";
import { normalizeToolArgs } from "./normalize-args.js";
import { LiveView, type CompactResult } from "./live-view.js";
import { STATIC_IDENTITY, STATIC_GUIDE, buildStaticByCwd, formatSkillsBlock, loadGlobalAgentsMd } from "./system-prompt.js";
import type { Compositor } from "../utils/compositor.js";
import { createToolUI } from "../utils/tool-interactive.js";
import { RESPONSE_RESERVE, DEFAULT_CONTEXT_WINDOW } from "./token-budget.js";
import { PACKAGE_VERSION } from "../utils/package-version.js";
import { wrapTrailingWithDynamicContext } from "../utils/message-utils.js";
import { getSettings, mergeJailSettings, updateSettings } from "../core/settings.js";
import { createToolProtocol, type ToolProtocol, type PendingToolCall as ProtocolPendingToolCall, type ToolResult as ProtocolToolResult } from "./tool-protocol.js";

import { discoverGlobalSkills, discoverProjectSkills } from "./skills.js";
import type { FileReadCache } from "./tools/read-file.js";
import { getReadOnlySandbox } from "./read-only-sandbox.js";
import { getJailTools, insideJail, jailInstructionsText, jailProfile, jailRoot, jailTooBroad, protectedPath, type JailRun } from "./jail.js";
import { jailRunStarts, stopJailWorkers } from "./jail-worker.js";
import { expandHome } from "./tools/expand-home.js";
import * as fs from "node:fs";
import { DEFAULT_REASONING_LEVELS, REASONING_LEVELS, effectiveReasoningLevel } from "../core/reasoning-levels.js";
import { splitContent } from "./content-parts.js";

type PendingToolCall = ProtocolPendingToolCall;

/** Run options plus what the bus asks for beyond the contract: a thinking
 *  level for this run only (agent:submit `thinking`), the agent mode's key
 *  (agent:submit `key`) — remembered when it is the conversation's first
 *  query — and the compare ticket of a `>>` question (agent:submit `compare`),
 *  handed to the second agent once this run's context is built. */
type RunOptions = AgentRunOptions & {
  thinking?: string;
  key?: string;
  agent?: string;
  historyEnabled?: boolean;
  compareTicket?: CompareTicket;
};

/** Reject on abort; orphaned `p` keeps running but its result is dropped. */
function raceAbort<T>(start: () => Promise<T> | T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  // Attach rejection handlers even if starting the operation itself aborts.
  const p = Promise.resolve().then(() => {
    if (signal.aborted) throw new Error("cancelled");
    return start();
  });
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/**
 * One-line summary of a tool description for the always-visible extension
 * catalog in the system prompt. The full description still reaches the LLM
 * via the API `tools` param (or load_tool in deferred-lookup mode).
 */
function summarizeDescription(desc: string): string {
  const firstLine = desc.split("\n", 1)[0]!;
  const sentenceEnd = firstLine.search(/[.!?](\s|$)/);
  const candidate = sentenceEnd > 0 ? firstLine.slice(0, sentenceEnd + 1) : firstLine;
  return candidate.length > 140 ? candidate.slice(0, 137) + "..." : candidate;
}

/** The text of the last assistant message, when it has any — the final
 *  answer a resumed conversation stands at. */
function lastAnswerText(messages: AgentShMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    const text = splitContent(message.content).text;
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

export interface AgentLoopConfig {
  bus: EventBus;
  llmClient: LlmClient;
  handlers: HandlerFunctions;
  initialModel?: Model;
  compositor?: Compositor;
  /** Instance ID from core — ensures history entries match the ID in prompts. */
  instanceId?: string;
  /** Discover global/project instructions and skills. Enabled by default. */
  ambientContext?: boolean;
  /** Save the conversation tree to disk after turns, quest starts and
   *  switches, and side answers — the CLI's main loop. Child hosts (panel
   *  sides, subagents) leave it off: their conversations are quests of
   *  main's tree, which main's loop saves. Off by default. */
  saveConversations?: boolean;
}

/** Re-sends of a request whose reply had neither text nor tool calls. */
const MAX_EMPTY_RETRIES = 2;
/** The last user message of the summary request on a switch with summary. */
const SIDEQUEST_SUMMARY_INSTRUCTION = "Sum up this sidequest for the main conversation in a few short lines: what was asked, and what was found or decided. Write it so the main conversation can use it without the details.";
/** Tools a jailed run hides: they act outside the project (child agents and
 *  workflows do not inherit the jail; the others type into the live shell). */
const JAIL_ESCAPES = new Set(["spawn_agent", "run_workflow", "terminal_keys", "user_shell"]);
/** The access a run has, for tool filtering. */
type RunAccess = Pick<RunOptions, "readOnly" | "terminalOnly" | "jail">;

/**
 * Whether `tool` is hidden and refused under `access` — the filter every run
 * of this loop applies. A terminal-only run keeps nothing but suggest_command.
 * A jailed run hides the tools that would escape the jail, and file tools
 * that name no path (they cannot be checked against it). A read-only run hides
 * mutating tools and delegation, and shell tools when no OS sandbox can
 * enforce the restriction. Read-only and jailed together — a panel side of a
 * jailed main, the only caller that combines them — apply both, and hide
 * shell tools outright: no sandbox is both read-only and confined to the jail.
 */
function toolBlocked(tool: ToolDefinition, access: RunAccess): boolean {
  if (access.terminalOnly) return tool.name !== "suggest_command";
  const jail = access.jail;
  const readOnly = access.readOnly === true;
  if (jail && readOnly) {
    if (tool.name === "bash" || tool.name === "pwsh") return true;
    return toolBlocked(tool, { jail }) || toolBlocked(tool, { readOnly: true });
  }
  if (jail) {
    if (JAIL_ESCAPES.has(tool.name) || tool.name === "pwsh") return true;
    if (tool.name === "bash") return !getJailTools();
    return tool.modifiesFiles === true && !tool.getDisplayInfo;
  }
  if (!readOnly) return false;
  // Child agents/workflows don't inherit this run's read-only policy yet, so
  // delegation tools would otherwise be a write escape hatch. terminal_keys
  // can type into the user's live shell, which is equivalent.
  if (tool.name === "spawn_agent" || tool.name === "run_workflow" || tool.name === "terminal_keys") return true;
  if (tool.name === "bash" || tool.name === "pwsh") return !getReadOnlySandbox();
  return tool.modifiesFiles === true;
}

/** A panel side: its child host, the access its answers run with (sampled
 *  when it started), and its running answer. */
interface SideRun {
  host: SideHost;
  access: RunAccess;
  controller: AbortController | null;
  running: boolean;
}
/** A jailed call refused before it ran; the model gets the message as the result. */
class JailRefusal extends Error {}

export class AgentLoop implements AgentBackend {
  private abortController: AbortController | null = null;
  private toolRegistry: ToolRegistry;
  private conversation: LiveView;
  /** The quest tree: main and its sidequests. The active quest's messages are
   *  this.conversation; a quest's own copy is stored when it is left. */
  private quests = new QuestTree();
  /** The summary request of a switch with summary; ash counts as busy while it runs. */
  private summaryRun: Promise<unknown> | null = null;
  /** Panel sides, by quest id: each runs on its own child host, read-only. */
  private sides = new Map<string, SideRun>();
  /** The second agent of a `>>` compare question, on its own child host. */
  private compare: CompareAgent;
  /** Save the tree to disk after turns and switches (AgentLoopConfig
   *  saveConversations); child hosts leave it off. */
  private saveConversations = false;
  /** The saved conversation this tree belongs to: a new id for every fresh
   *  tree, kept on resume. */
  private conversationId: string = randomUUID();
  /** Fixed by the conversation's first prompt: the agent mode's key, the
   *  folder (the cwd then) and the creation time its saved file keeps. */
  private conversationKey: string | undefined;
  private conversationFolder: string | undefined;
  private conversationCreatedAt: number | undefined;
  /** A save error was already shown for this conversation (at most one). */
  private saveErrorShown = false;
  /** The access main's current or last run had — a panel side inherits it:
   *  read-only always, and as confined as this is. */
  private mainAccess: {
    readOnly?: boolean;
    terminalOnly?: boolean;
    jail?: JailRun;
    systemPrompt?: string;
    appendSystemPrompt?: string;
  } = {};
  /** The prompt id of the running turn, while one runs: a panel side forks
   *  at the last finished prompt, not at this one. */
  private runningPromptId: string | null = null;
  private fileReadCache: FileReadCache;
  /** This loop ran jailed: its jail workers stop with it. */
  private usedJail = false;
  private activeModel: Model;
  private activeEndpoint: ModelEndpoint | undefined;
  private boundListeners: Array<{ event: string; fn: (...args: any[]) => void }> = [];
  private boundPipeListeners: Array<{ event: string; fn: (...args: any[]) => any; async: boolean }> = [];
  private lastProjectSkillNames = new Set<string>();
  private steerQueue: Array<{ text: string; images?: ImageContent[]; id?: string }> = [];

  // ── Session telemetry: per-session behavioral counters ──
  // Exposed to extensions via the agent:get-* handlers below.
  private sessionStartTime = Date.now();
  private toolCallCounts = new Map<string, { success: number; error: number }>();
  private totalToolCalls = 0;
  private totalToolErrors = 0;
  private totalResolutions = 0;
  private compactionCount = 0;
  private cumulativeCompactedTokens = 0;
  private peakConversationTokens = 0;
  private queryCount = 0;
  private totalLoopIterations = 0;

  // Resolution pattern tracking: "error X later resolved by action Y".
  // Populated/consumed in executeLoop; surfaced via agent:get-counters.
  private lastErrorByTool = new Map<string, string>(); // tool → error summary
  private lastErrorByFile = new Map<string, string>(); // file path → error summary


  private bus: EventBus;
  private llmClient: LlmClient;
  private handlers: HandlerFunctions;
  private thinkingLevel = "off";
  /** A level set for this session (agent modes, /thinking without persist);
   *  it outranks settings.json until a persisted level replaces it. */
  private sessionThinking: string | null = null;
  private activeRun: Promise<AgentRunResult> | null = null;
  private runState: { options: RunOptions; result: AgentRunResult } | null = null;
  private disposed = false;
  private ambientContext: boolean;
  private boundHandlers: Array<() => void> = [];
  private legacySubmission = 0;
  private acceptingSteer = false;

  private settings(): ReturnType<typeof getSettings> {
    return this.handlers.call("config:settings")?.get() ?? getSettings();
  }

  private updateSettings(patch: Parameters<typeof updateSettings>[0]): boolean {
    const service = this.handlers.call("config:settings");
    return (service ? service.update(patch) : updateSettings(patch)) !== false;
  }
  private compositor: Compositor | null = null;
  private toolProtocol: ToolProtocol;
  private instanceId: string;

  constructor(config: AgentLoopConfig) {
    this.ambientContext = config.ambientContext ?? true;
    this.saveConversations = config.saveConversations === true;
    this.bus = config.bus;
    this.llmClient = config.llmClient;
    this.handlers = config.handlers;
    this.thinkingLevel = this.settings().thinkingLevel ?? "off";
    this.compositor = config.compositor ?? null;
    this.instanceId = config.instanceId ?? "unknown";
    this.toolRegistry = new ToolRegistry(this.handlers);
    this.fileReadCache = (this.handlers.call("agent:file-read-cache") as FileReadCache | undefined) ?? new Map();

    this.conversation = new LiveView(this.handlers, this.instanceId);

    this.activeModel = config.initialModel ?? { id: config.llmClient.model, provider: "custom" };
    this.activeEndpoint = this.resolveEndpoint(this.activeModel);

    // The second agent of a `>>` compare question. Its services read this
    // loop's state synchronously at each handover, while the run is current.
    this.compare = new CompareAgent({
      bus: this.bus,
      llmClient: this.llmClient,
      cwd: () => (this.handlers.call("cwd") as string | undefined) || process.cwd(),
      toolMode: () => this.settings().toolMode ?? "api",
      compaction: () => {
        const { autoCompact, autoCompactThreshold } = this.settings();
        return { autoCompact, autoCompactThreshold };
      },
      models: () => this.pullModels(),
      endpoint: (model) => this.resolveEndpoint(model),
      requestBody: (provider) => this.settings().providers?.[provider]?.requestBody,
      reasoningParams: (model, endpoint, preferred) => this.reasoningParamsFor(model, endpoint, preferred),
      thinkingLevel: () => this.runState?.options.thinking ?? this.thinkingPreference(),
      sideAccess: () => {
        const side = this.sideAccess();
        return {
          tools: side.tools,
          terminalOnly: side.options.terminalOnly === true,
          ...(side.options.jail ? { jail: side.options.jail } : {}),
        };
      },
      suggestCommand: () => this.findTool("suggest_command"),
    });

    // Tool protocol — controls how tools are presented to the LLM
    const { names: fromExtensions } = this.bus.emitPipe("agent:core-tools:collect", { names: [] });
    const coreTools = Array.from(new Set([...(this.settings().coreTools ?? []), ...fromExtensions]));
    this.toolProtocol = createToolProtocol(
      this.settings().toolMode ?? "api",
      coreTools,
    );

    // Register any protocol-provided tools (e.g. load_tool for deferred-lookup).
    const protocolTools = this.toolProtocol.getProtocolTools?.() ?? [];
    for (const t of protocolTools) this.registerTool(t);

    // Register handlers — extensions can advise these
    this.registerHandlers();

  }

  /** Subscribe to bus events — activates this backend. */
  wire(): void {
    if (this.disposed) throw new Error("AgentLoop is disposed");
    if (this.boundListeners.length) return;
    const define = (name: string, fn: (...args: any[]) => any) => {
      const dispose = this.handlers.define(name, fn);
      if (dispose) this.boundHandlers.push(dispose);
    };
    define("agent:run", ({ query, ...options }: AgentRunInput) => this.run(query, options));
    // Unlike the legacy bus event, this callable must never start an idle turn.
    define("agent:steer-active", (text: string): boolean => {
      if (!this.activeRun || !this.abortController || this.abortController.signal.aborted || !this.acceptingSteer) return false;
      this.steerQueue.push({ text });
      this.bus.emit("agent:steer-queued", { text, depth: this.steerQueue.length });
      return true;
    });
    define("agent:dispose", () => this.dispose());
    define("agent:snapshot", () => this.snapshot());
    define("agent:restore", (snapshot: AgentSnapshot) => this.restore(snapshot));
    const on = <K extends keyof BusEvents>(
      event: K,
      fn: (payload: BusEvents[K]) => void,
    ) => {
      this.bus.on(event, fn);
      this.boundListeners.push({ event, fn });
    };
    const onPipe = <K extends keyof BusEvents>(
      event: K,
      fn: (payload: BusEvents[K]) => BusEvents[K] | void,
    ) => {
      this.bus.onPipe(event, fn as any);
      this.boundPipeListeners.push({ event, fn, async: false });
    };
    const onPipeAsync = <K extends keyof BusEvents>(
      event: K,
      fn: (payload: BusEvents[K]) => Promise<BusEvents[K] | void>,
    ) => {
      this.bus.onPipeAsync(event, fn as any);
      this.boundPipeListeners.push({ event, fn, async: true });
    };

    onPipe("agent:tools", (acc) => {
      // Read internal storage, NOT this.getTools() — that queries the
      // pipe and would recurse.
      for (const tool of this.toolRegistry.allView()) acc.tools.push(tool);
      return acc;
    });
    onPipe("agent:instructions", (acc) => {
      for (const [name] of this.instructions) {
        const text = this.handlers.call(`instruction:${name}`) as string;
        acc.instructions.push({ name, text });
      }
      return acc;
    });
    onPipe("agent:skills", (acc) => {
      for (const [name] of this.skills) {
        const view = this.handlers.call(`skill:${name}:view`) as SkillView;
        acc.skills.push({ name, description: view.description, filePath: view.filePath });
      }
      return acc;
    });


    on("agent:submit", ({ query, images, readOnly, terminalOnly, jail, systemPrompt, thinking, key, agent, history, compare }) => {
      // A question without `compare` ends the second agent; one with it owes
      // exactly one agent:compare-done, whatever happens to the question.
      let compareTicket: CompareTicket | undefined;
      if (compare) compareTicket = this.compare.begin(compare);
      else this.compare.drop();
      // Read-only and terminal-only are stricter than a jail and win.
      let jailed: JailRun | undefined;
      if (jail && !readOnly && !terminalOnly) {
        const root = jailRoot((this.handlers.call("cwd") as string | undefined) || process.cwd());
        const tooBroad = jailTooBroad(root);
        if (tooBroad) {
          this.bus.emit("agent:processing-start", {});
          this.bus.emit("agent:error", { message: `Jail: ${tooBroad} (${root}). cd into a project first; nothing was sent.` });
          this.bus.emit("agent:processing-done", {});
          compareTicket?.refused();
          return;
        }
        // The `jail` settings section, with what the key asked for on top.
        const options = mergeJailSettings(this.settings().jail, typeof jail === "object" ? jail : undefined);
        jailed = { root, ...(Object.keys(options).length > 0 ? { options } : {}) };
        jailRunStarts(jailed);
        this.usedJail = true;
      }
      this.submitLegacy(query, images, {
        readOnly,
        terminalOnly,
        // The run's own level; an unknown one is ignored, not an error.
        ...(thinking && (REASONING_LEVELS as readonly string[]).includes(thinking) ? { thinking } : {}),
        // The mode's key, remembered when this is the conversation's first query.
        key,
        agent,
        ...(history === false ? { historyEnabled: false } : {}),
        ...(jailed ? { jail: jailed } : {}),
        ...(systemPrompt?.mode === "replace" ? { systemPrompt: systemPrompt.text } : {}),
        ...(systemPrompt?.mode === "append" ? { appendSystemPrompt: systemPrompt.text } : {}),
        ...(compareTicket ? { compareTicket } : {}),
      }).catch(() => { compareTicket?.refused(); });
    });
    on("agent:cancel-request", (e) => {
      this.abortController?.abort(e.silent ? "silent" : undefined);
      // Ctrl-C stops the second agent too — also when only it still runs.
      this.compare.cancel();
    });
    on("agent:compare-end", () => this.compare.drop());
    on("agent:steer", ({ text, images, id }) => {
      if (!this.abortController) {
        this.startRun(text, { images }, true).catch(() => {});
        return;
      }
      // Re-sending a pending id edits that message in place.
      const existing = id === undefined ? -1 : this.steerQueue.findIndex((m) => m.id === id);
      if (existing < 0) this.steerQueue.push({ text, images, id });
      else this.steerQueue[existing] = { text, images, id };
      this.bus.emit("agent:steer-queued", { text, id, depth: this.steerQueue.length });
    });
    on("agent:steer-cancel", (e) => {
      const id = e?.id;
      const index = id === undefined ? this.steerQueue.length - 1 : this.steerQueue.findIndex((m) => m.id === id);
      const [dropped] = index < 0 ? [] : this.steerQueue.splice(index, 1);
      if (dropped) this.bus.emit("agent:steer-dropped", { texts: [dropped.text], ids: [dropped.id], reason: "cancelled" });
    });
    on("agent:append-user-message", ({ text }) => {
      this.conversation.appendUserMessage(text);
      this.bus.emit("conversation:message-appended", { role: "user", content: text });
    });
    on("config:switch-model", ({ id, provider, persist = true }) => {
      const found = this.pullModels().find((m) => m.id === id && m.provider === provider);
      if (!found) {
        this.bus.emit("ui:error", { message: `Unknown model: ${provider}:${id}` });
        return;
      }
      if (this.activeModel.id === found.id && this.activeModel.provider === found.provider && this.activeEndpoint) {
        return;
      }
      this.activeModel = found;
      this.activeEndpoint = this.resolveEndpoint(found);
      if (this.activeEndpoint) {
        this.llmClient.reconfigure({ apiKey: this.activeEndpoint.apiKey, baseURL: this.activeEndpoint.baseURL, model: found.id, requestBody: this.settings().providers?.[found.provider]?.requestBody });
      } else {
        this.llmClient.model = found.id;
      }
      this.emitIdentity();

      if (persist) {
        // Persist as the new default — selection survives restart. Safe even for
        // dynamic providers: agent-backend defers model resolution to
        // core:extensions-loaded, so the extension re-registers before the
        // persisted default is looked up.
        const saved = this.updateSettings({
          defaultProvider: found.provider,
          providers: { [found.provider]: { defaultModel: found.id } },
        });
        this.bus.emit("ui:info", { message: `Model: ${found.provider}: ${found.id} (${saved ? "saved as default" : "this session only; settings not saved"})` });
      }
      this.bus.emit("config:changed", {});
    });
    on("agent:models-changed", () => {
      const models = this.pullModels();
      const prev = this.activeModel;
      const fresh = models.find((m) => m.id === prev.id && m.provider === prev.provider);
      // Track key/endpoint changes even for a ghost model; a removed key disables the client.
      const ep = this.resolveEndpoint(fresh ?? prev);
      if (ep && (ep.apiKey !== this.activeEndpoint?.apiKey || ep.baseURL !== this.activeEndpoint?.baseURL)) {
        this.llmClient.reconfigure({ apiKey: ep.apiKey, baseURL: ep.baseURL, model: prev.id, requestBody: this.settings().providers?.[prev.provider]?.requestBody });
      } else if (!ep && this.activeEndpoint) {
        this.llmClient.disable();
      }
      this.activeEndpoint = ep;
      let identityChanged = false;
      if (fresh) {
        this.activeModel = fresh;
        identityChanged = fresh.contextWindow !== prev.contextWindow;
      } else {
        // Ghost: keep prev active so mid-turn stream() doesn't switch models.
        this.bus.emit("ui:info", {
          message: `${prev.provider}:${prev.id} is not in the refreshed catalog — keeping it active until you /model to another.`,
        });
      }
      if (identityChanged) this.emitIdentity();
      this.bus.emit("config:changed", {});
    });
    onPipe("config:get-models", () => {
      const models = this.pullModels();
      const list = [...models];
      // Surface a ghost active model so /model still shows it.
      if (!models.some((m) => m.id === this.activeModel.id && m.provider === this.activeModel.provider)) {
        list.push(this.activeModel);
      }
      return { models: list, active: this.activeModel };
    });
    on("config:set-thinking", ({ level, persist = true }) => {
      if (!(REASONING_LEVELS as readonly string[]).includes(level)) {
        this.bus.emit("ui:error", { message: `Unknown thinking level: ${level}. Use: ${this.thinkingLevels().join(", ")}` });
        return;
      }
      const mode = this.activeModel;
      if (level !== "off" && mode.reasoning === false) {
        this.bus.emit("ui:error", { message: `Model ${mode.id} does not support thinking.` });
        return;
      }
      if (level !== "off" && mode.supportsReasoningEffort === false) {
        this.bus.emit("ui:error", { message: `Provider ${mode.provider} does not support reasoning_effort.` });
        return;
      }
      // The preference is global; each model uses its nearest declared level.
      this.thinkingLevel = level;
      if (persist) {
        // /thinking sets the default: the session override steps aside.
        this.sessionThinking = null;
        this.updateSettings({ thinkingLevel: level });
      } else {
        this.sessionThinking = level;
      }
      const applied = effectiveReasoningLevel(level, mode.reasoningLevels);
      if (applied !== level) this.bus.emit("ui:info", { message: `Thinking: ${mode.id} supports ${this.thinkingLevels().join(", ")}; using ${applied}.` });
      this.bus.emit("config:changed", {});
    });
    onPipe("config:get-thinking", () => {
      const mode = this.activeModel;
      const declared = mode.reasoningLevels;
      const supported = mode.reasoning !== false && mode.supportsReasoningEffort !== false
        && (!declared || declared.some((l) => l !== "off"));
      return { level: this.thinkingLevelFor(mode), levels: this.thinkingLevels(), supported };
    });
    on("agent:reset-session", () => {
      this.cancel();
      this.conversation = new LiveView(this.handlers, this.instanceId);
      // A new folder or a switch turned over drops the tree: a fresh main.
      // The sides of dropped quests are cancelled first, then retired.
      const before = new Set(this.quests.all().map((q) => q.id));
      this.quests = new QuestTree();
      this.dropSidesOutside(before);
      this.compare.drop();
      this.lastProjectSkillNames.clear();
      // A fresh tree is a new saved conversation.
      this.freshConversation();
    });
    // Esc on an empty agent prompt: the prompts still in the conversation
    // (compaction may have folded older ones away), and going back to one.
    onPipe("agent:get-prompts", (acc) => {
      if (this.busy()) return acc;
      const prompts = this.conversation.get().flatMap((message) => {
        const meta = message.meta as { promptId?: string; prompt?: string } | undefined;
        return meta?.promptId && typeof meta.prompt === "string" ? [{ id: meta.promptId, text: meta.prompt }] : [];
      });
      return { ...acc, prompts };
    });
    on("agent:rewind", ({ id }) => {
      if (this.busy()) {
        this.bus.emit("ui:error", { message: "Cannot go back while the agent is answering." });
        return;
      }
      // Going back also drops the sidequests forked in the forgotten part.
      const before = new Set(this.quests.all().map((q) => q.id));
      const kept = this.quests.rewind(this.conversation.get(), id);
      if (!kept) {
        this.bus.emit("ui:error", { message: "That prompt is no longer in the conversation." });
        return;
      }
      // A dropped quest's running side is cancelled first, then retired.
      this.dropSidesOutside(before);
      this.compare.drop();
      this.conversation.replace(kept);
      this.fileReadCache.clear();
    });
    // The quest tree (Esc shows it): main and its sidequests. Answered while
    // busy too; a backend that does not answer keeps the caller's flat list.
    onPipe("agent:get-quests", (acc) => ({ ...acc, quests: this.questInfos() }));
    // The saved conversations of a folder (Esc lists them to resume one):
    // newest first, at most 30, without the one open here.
    onPipe("agent:get-conversations", (acc) => ({
      ...acc,
      conversations: this.conversationInfos(acc.folder, acc.key),
    }));
    on("agent:resume-conversation", ({ id }) => this.resumeConversation(id));
    on("agent:quest-start", ({ fromPromptId }) => {
      if (this.busy()) {
        this.bus.emit("ui:error", { message: "Cannot start a sidequest while the agent is answering." });
        return;
      }
      const started = this.quests.start(this.conversation.get(), fromPromptId);
      if (!started.ok) {
        this.bus.emit("ui:error", { message: started.error });
        return;
      }
      if (this.activateQuest(started.quest.id)) {
        this.bus.emit("agent:quest-switched", { id: started.quest.id });
        this.persistConversation();
      }
    });
    on("agent:quest-switch", ({ id, summary }) => {
      void this.questSwitch(id, summary === true).catch(() => {});
    });
    // Panel sides: a parallel read-only sidequest on its own child host.
    // Allowed while main is answering — that is the point.
    on("agent:side-start", ({ text, requestId }) => {
      void this.sideStart(text, requestId).catch((e) => {
        const error = `Side quest failed: ${e instanceof Error ? e.message : String(e)}`;
        // The panel waiting on the requestId shows the error; a start without
        // one has no panel to claim it, so it keeps the ui:error.
        this.bus.emit("agent:side-start-failed", { ...(requestId ? { requestId } : {}), error });
        if (!requestId) this.bus.emit("ui:error", { message: error });
      });
    });
    on("agent:side-ask", ({ id, text }) => {
      void this.sideAsk(id, text).catch((e) => {
        this.bus.emit("ui:error", { message: `Side quest failed: ${e instanceof Error ? e.message : String(e)}` });
      });
    });
    on("agent:side-cancel", ({ id }) => {
      const side = this.sides.get(id);
      if (!side) {
        this.bus.emit("ui:error", { message: "No such side quest." });
        return;
      }
      side.controller?.abort();
    });
    on("agent:compact-request", async () => {
      // Force compaction. Strategy lives behind `conversation:compact`.
      const stats = await this.compactWithHooks(0, 0, true);
      if (stats) {
        this.bus.emit("ui:info", {
          message: `(compacted: ~${stats.before.toLocaleString()} → ~${stats.after.toLocaleString()} tokens)`,
        });
      } else {
        this.bus.emit("ui:info", { message: "(nothing to compact)" });
      }
    });
    onPipe("context:get-stats", () => ({
      activeTokens: this.conversation.estimateTokens(),
      totalTokens: this.conversation.estimatePromptTokens(),
      budgetTokens: this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    }));

    onPipe("context:snapshot", (payload) => {
      payload.messages = this.conversation.get();
      payload.contextWindow = this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      payload.activeTokens = payload.skipTokens ? 0 : this.conversation.estimateTokens();
      return payload;
    });

    onPipeAsync("context:compact", async (payload) => {
      const stats = await this.compactWithHooks(0, undefined, false, payload.strategy);
      if (stats) payload.stats = { before: stats.before, after: stats.after, evictedCount: stats.evictedCount };
      return payload;
    });

    // Accumulate counters regardless of which compaction strategy ran.
    on("conversation:after-compact", ({ beforeTokens, afterTokens }) => {
      this.compactionCount++;
      this.cumulativeCompactedTokens += Math.max(0, beforeTokens - afterTokens);
      if (beforeTokens > this.peakConversationTokens) {
        this.peakConversationTokens = beforeTokens;
      }
      // The "File unchanged" stub assumes the prior read output is still
      // in context; compaction can evict it. Clear so the next read re-emits.
      this.fileReadCache.clear();
    });

    on("shell:cwd-change", ({ cwd }) => {
      if (!this.ambientContext) return;
      const projectSkills = discoverProjectSkills(cwd);
      const newNames = new Set(projectSkills.map(s => s.name));

      if (newNames.size === this.lastProjectSkillNames.size &&
          [...newNames].every(n => this.lastProjectSkillNames.has(n))) {
        return; // no change
      }
      this.lastProjectSkillNames = newNames;

      if (projectSkills.length > 0) {
        const names = projectSkills.map(s => s.name).join(", ");
        const note = `[Project skills available: ${names}. Use list_skills for details, read_file to load.]`;
        this.conversation.addSystemNote(note);
        this.bus.emit("conversation:message-appended", { role: "system", content: note });
      }
    });
    this.emitIdentity();
  }

  /** Unsubscribe from bus events — deactivates this backend. */
  unwire(): void {
    for (const dispose of this.boundHandlers.splice(0)) dispose();
    for (const { event, fn } of this.boundListeners) {
      this.bus.off(event as any, fn);
    }
    this.boundListeners = [];
    for (const { event, fn, async } of this.boundPipeListeners) {
      if (async) this.bus.offPipeAsync(event as any, fn);
      else this.bus.offPipe(event as any, fn);
    }
    this.boundPipeListeners = [];
  }

  /** Register a tool (used by extensions via ctx.agent.registerTool). */
  registerTool(tool: ToolDefinition): void {
    this.toolRegistry.register(tool);
  }

  /** Unregister a tool by name. */
  unregisterTool(name: string): void {
    this.toolRegistry.unregister(name);
  }

  /** Get all registered tools (union of builtins + extension contributions). */
  getTools(): ToolDefinition[] {
    const tools = this.bus.emitPipe("agent:tools", { tools: [] }).tools;
    return [...new Map([...this.toolRegistry.allView(), ...tools].map(t => [t.name, t])).values()];
  }

  /** Find a tool by name across the full pipe union. */
  private findTool(name: string): ToolDefinition | undefined {
    return this.getTools().find((t) => t.name === name);
  }

  private readOnlyRun(): boolean {
    return this.runState?.options.readOnly === true;
  }

  private terminalOnlyRun(): boolean {
    return this.runState?.options.terminalOnly === true;
  }

  private jailRun(): JailRun | undefined {
    return this.runState?.options.jail;
  }

  /** The run's own tool filter — see toolBlocked for the branches. */
  private readOnlyBlocked(tool: ToolDefinition): boolean {
    return toolBlocked(tool, this.runState?.options ?? {});
  }

  private readOnlyInstructions(): string {
    const shellBlocked = !getReadOnlySandbox();
    const canSuggest = !!this.findTool("suggest_command");
    const lines = [
      "# Read-only mode",
      "This run has no write access. Do not attempt to modify files, configuration, packages, services, or git state.",
      shellBlocked
        ? "Shell commands are unavailable because no OS read-only sandbox (bubblewrap) could be started. Use the read-only file tools (ls, read_file, grep, glob) for inspection."
        : "Shell commands run in an OS read-only filesystem sandbox: you can inspect logs and state (journalctl, systemctl status, ps, tail, cat, grep, …), but writes outside a private /tmp fail.",
      canSuggest
        ? "When the user's goal requires a change, explain briefly and call suggest_command with one command. It is placed at their shell prompt, where they can review it and press Enter."
        : "When the user's goal requires a change, explain it and give them the exact command to run themselves.",
    ];
    return lines.join("\n");
  }

  /** Why this jailed call would change something outside the jail, or null.
   *  ash's file tools run in the jail too (the jail worker); the paths are
   *  checked anyway, for a clear answer before the call and for tools from
   *  extensions, which run in agent-sh itself. */
  private jailEscape(tool: ToolDefinition, args: Record<string, unknown>): string | null {
    const jail = this.jailRun();
    if (!jail || !tool.modifiesFiles || tool.name === "bash") return null;
    let named: string[] = [];
    try {
      named = (tool.getDisplayInfo?.(args)?.locations ?? [])
        .map((location) => location.path)
        .filter((p): p is string => typeof p === "string" && p.length > 0);
    } catch { /* unreadable arguments: nothing named */ }
    if (named.length === 0) return `Jail: ${tool.name} names no file, so it cannot be checked against ${jail.root}.`;
    const cwd = (this.handlers.call("cwd") as string | undefined) || process.cwd();
    const outside = named.find((p) => !insideJail(path.resolve(cwd, expandHome(p)), jail.root));
    if (outside) {
      return `Jail: ${outside} is outside ${jail.root}. This run can change files only there; ` +
        "for a change elsewhere, explain it and use suggest_command so the user can run it.";
    }
    for (const p of named) {
      const hit = protectedPath(path.resolve(cwd, expandHome(p)), jail.root);
      if (hit) {
        return `Jail: ${p} is protected (${hit} runs code later, outside the jail: git config and hooks, ` +
          "agent hook settings), so it stays read-only. Explain the change and use suggest_command so the user can make it.";
      }
    }
    return null;
  }

  private jailInstructions(jail: JailRun): string {
    if (!getJailTools()) {
      return [
        "# Jailed mode",
        `You can change files only under ${jail.root} (the project). Writes anywhere else are refused.`,
        "Shell commands are unavailable because no OS sandbox (bubblewrap) could be started.",
        "For a change outside the project, explain it and call suggest_command so the user can run it.",
      ].join("\n");
    }
    return jailInstructionsText(jailProfile(jail.root, jail.options));
  }

  private terminalOnlyInstructions(): string {
    const canSuggest = !!this.findTool("suggest_command");
    return [
      "# Terminal-only mode",
      "This run has no tools for reading files or running commands. Answer from the user's terminal history " +
        "(the <shell_events> block: commands they ran and their output) and this conversation. " +
        "If that is not enough to answer, say what is missing and which command would show it.",
      canSuggest
        ? "When the user should run a command, explain it and call suggest_command with it. It is placed at their shell prompt, where they can review it and press Enter."
        : "When the user should run a command, give them the exact command to run themselves.",
    ].join("\n");
  }

  // ── Extension instructions, skills & tool tracking ──────────────────

  /** Instructions keyed by name, with extension attribution. */
  private instructions = new Map<string, { text: string; extensionName: string }>();

  /** Skills keyed by name, with extension attribution. */
  private skills = new Map<string, { description: string; filePath: string; extensionName: string }>();

  /** Tool → extension name attribution. */
  private toolExtensions = new Map<string, string>();

  /** Register a named instruction block for the system prompt. */
  registerInstruction(name: string, text: string, extensionName: string): void {
    this.instructions.set(name, { text, extensionName });
    this.handlers.define(`instruction:${name}`, () => this.instructions.get(name)?.text ?? "");
  }

  removeInstruction(name: string): void {
    this.instructions.delete(name);
    // Handler entry retained so external advisors survive a reload of the owner.
  }

  /** Register a named skill (on-demand reference material). */
  registerSkill(name: string, description: string, filePath: string, extensionName: string): void {
    this.skills.set(name, { description, filePath, extensionName });
    this.handlers.define(`skill:${name}:view`, (): SkillView => {
      const s = this.skills.get(name);
      return { description: s?.description ?? "", filePath: s?.filePath ?? "" };
    });
  }

  removeSkill(name: string): void {
    this.skills.delete(name);
    // Handler entry retained so external advisors survive a reload of the owner.
  }

  /**
   * Build the "Extensions" section of the system prompt. Includes tools,
   * skills, and instructions contributed by extensions (i.e. anything
   * registered via ctx.agent.registerTool/Skill/Instruction). AgentLoop's
   * own builtins are excluded by name — they're documented elsewhere in
   * the prompt or in the tool API params.
   */
  buildExtensionSections(): string[] {
    const BUILTIN_TOOLS = new Set([
      "bash", "read_file", "write_file", "edit_file", "grep", "glob", "ls",
      "list_skills",
    ]);
    const BUILTIN_INSTRUCTIONS = new Set(["recall-guidance"]);
    const BUILTIN_SKILLS = new Set<string>();

    const allTools = this.bus.emitPipe("agent:tools", { tools: [] }).tools;
    const allInstructions = this.bus.emitPipe("agent:instructions", { instructions: [] }).instructions;
    const allSkills = this.bus.emitPipe("agent:skills", { skills: [] }).skills;

    const extTools = this.toolProtocol.mode === "api"
      ? []
      : allTools.filter((t) => !BUILTIN_TOOLS.has(t.name));
    const extInstructions = allInstructions.filter((i) => !BUILTIN_INSTRUCTIONS.has(i.name));
    const extSkills = allSkills.filter((s) => !BUILTIN_SKILLS.has(s.name));

    if (extTools.length + extInstructions.length + extSkills.length === 0) return [];

    const parts: string[] = [];
    if (extTools.length > 0)
      parts.push("### Tools\n" + extTools.map(t => `${t.name} — ${summarizeDescription(t.description)}`).join("\n"));
    if (extSkills.length > 0)
      parts.push("### Skills\n" + extSkills.map(s => `${s.name}: ${s.description}\n  → ${s.filePath}`).join("\n\n"));
    if (extInstructions.length > 0)
      parts.push("### Instructions\n" + extInstructions.map(i => i.text).join("\n\n"));
    return [`## Extensions\n${parts.join("\n\n")}`];
  }

  /** Rejects concurrent calls; the returned promise is the engine's own run. */
  run(query: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    return this.startRun(query, options);
  }

  private startRun(query: string, options: RunOptions, immediate = false): Promise<AgentRunResult> {
    if (this.disposed) return Promise.reject(new Error("AgentLoop is disposed"));
    if (this.busy()) return Promise.reject(new Error("AgentLoop is busy"));
    for (const [name, value] of [["maxIterations", options.maxIterations], ["budgetTokens", options.budgetTokens]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        return Promise.reject(new Error(`${name} must be a non-negative safe integer`));
      }
    }
    // Reserve synchronously, before any event or callback can re-enter run().
    const controller = new AbortController();
    this.abortController = controller;
    this.acceptingSteer = true;
    let start!: () => void;
    const pending = new Promise<AgentRunResult>((resolve, reject) => {
      start = () => { this.handleQuery(query, options, controller).then(resolve, reject); };
    });
    const promise = pending.finally(() => {
      if (this.activeRun === promise) this.activeRun = null;
    });
    this.activeRun = promise;
    // Legacy submit must announce processing-start before idle observers run.
    if (immediate) start();
    else queueMicrotask(start);
    return promise;
  }

  private async submitLegacy(
    query: string,
    images?: ImageContent[],
    modeOptions: Pick<RunOptions, "readOnly" | "terminalOnly" | "jail" | "systemPrompt" | "appendSystemPrompt" | "thinking" | "key" | "agent" | "historyEnabled" | "compareTicket"> = {},
  ): Promise<void> {
    const submission = ++this.legacySubmission;
    const ticket = modeOptions.compareTicket;
    const previous = this.activeRun;
    if (previous) {
      this.cancel();
      await previous;
      // Superseded by a newer submit, or disposed while waiting: the question
      // never ran, and its compare ticket is settled here.
      if (submission !== this.legacySubmission) {
        ticket?.cancelled();
        return;
      }
      if (this.disposed) {
        ticket?.refused();
        return;
      }
    }
    if (this.summaryRun) {
      // A switch is writing a summary; the query is refused, not queued into
      // whatever quest the switch lands on.
      this.bus.emit("ui:error", { message: "Cannot send while a sidequest summary is being written." });
      ticket?.refused();
      return;
    }
    await this.startRun(query, { images, ...modeOptions }, true);
  }

  private wireHistory(): AgentSnapshot["messages"] {
    return structuredClone(this.conversation.forLLM().map(message => {
      const { meta: _meta, ...wire } = message as typeof message & { meta?: unknown };
      return wire;
    }));
  }

  snapshot(): AgentSnapshot {
    if (this.activeRun) throw new Error("AgentLoop is busy");
    return { version: 1, messages: this.wireHistory() };
  }

  restore(snapshot: AgentSnapshot): void {
    if (this.disposed) throw new Error("AgentLoop is disposed");
    if (this.activeRun) throw new Error("AgentLoop is busy");
    if (snapshot.version !== 1 || !Array.isArray(snapshot.messages)) throw new Error("Unsupported AgentLoop snapshot");
    const before = new Set(this.quests.all().map((q) => q.id));
    this.conversation = new LiveView(this.handlers, this.instanceId);
    this.conversation.replaceMessages(structuredClone(snapshot.messages));
    // A restored conversation is a fresh tree: one main, no sidequests.
    this.quests = new QuestTree();
    this.dropSidesOutside(before);
    this.compare.drop();
    this.fileReadCache.clear();
    this.lastProjectSkillNames.clear();
    this.freshConversation();
  }

  /** Store the LiveView's messages in their quest and load the target's,
   *  like restore; clears the file-read cache. False when the quest is gone. */
  private activateQuest(id: string): boolean {
    const messages = this.quests.activate(id, this.conversation.get());
    if (!messages) {
      this.bus.emit("ui:error", { message: "No such quest." });
      return false;
    }
    this.conversation = new LiveView(this.handlers, this.instanceId);
    this.conversation.replaceMessages(structuredClone(messages));
    this.fileReadCache.clear();
    // A side switched into runs in the main loop from now on, with the mode's
    // normal access: its child host retires. (A running side is never switched
    // into — questSwitch refuses it.)
    this.retireSide(id);
    // A quest start or switch replaces the conversation: the second agent of a
    // compare question goes with it.
    this.compare.drop();
    return true;
  }

  /** Make quest `id` active. With summary — only when `id` is an ancestor of
   *  the active quest, else the flag is ignored — the active quest's model
   *  first sums the side up, kept as the target's pending summary. A failed
   *  or cancelled summary still switches, with the error shown. */
  private async questSwitch(id: string, withSummary: boolean): Promise<void> {
    if (this.busy()) {
      this.bus.emit("ui:error", { message: "Cannot switch quests while the agent is answering." });
      return;
    }
    if (id === this.quests.activeId) return;
    const target = this.quests.get(id);
    if (!target) {
      this.bus.emit("ui:error", { message: "No such quest." });
      return;
    }
    // A side whose answer is still running stays on its own host.
    if (this.sides.get(id)?.running) {
      this.bus.emit("ui:error", { message: "That side quest is still running." });
      return;
    }
    const from = this.quests.activeId;
    if (withSummary && this.quests.isAncestor(id, from)) {
      const text = await this.writeSidequestSummary();
      // Runs and switches were refused while it wrote; a reset meanwhile may
      // have dropped the tree, which the identity check and activateQuest catch.
      if (text !== null && this.quests.get(id) === target) {
        target.pendingSummary = text;
        this.bus.emit("agent:quest-summary", { questId: from, targetId: id, text });
      }
    }
    if (this.activateQuest(id)) {
      this.bus.emit("agent:quest-switched", { id });
      this.persistConversation();
    }
  }

  /** One model request that sums the active quest up for the quest it returns
   *  to: the quest's messages plus the instruction as the last user message,
   *  no tools, on the same client and model its queries use. The request and
   *  its answer are kept in no quest's history. Null when it failed or was
   *  cancelled; the caller still switches and shows the error. */
  private async writeSidequestSummary(): Promise<string | null> {
    const controller = new AbortController();
    this.abortController = controller;
    const run = this.summaryRequest(controller.signal);
    // The busy marker never rejects, so awaiting it anywhere is safe.
    const marker = run.then(() => undefined, () => undefined);
    this.summaryRun = marker;
    try {
      return await run;
    } catch (e) {
      const reason = controller.signal.aborted
        ? "cancelled"
        : e instanceof Error ? e.message : String(e);
      this.bus.emit("ui:error", { message: `Sidequest summary failed: ${reason}` });
      return null;
    } finally {
      if (this.summaryRun === marker) this.summaryRun = null;
      if (this.abortController === controller) this.abortController = null;
    }
  }

  private async summaryRequest(signal: AbortSignal): Promise<string> {
    const messages = [
      ...this.conversation.forLLM(),
      { role: "user" as const, content: SIDEQUEST_SUMMARY_INSTRUCTION },
    ];
    const stream = await raceAbort(
      () => this.llmClient.stream({ messages, model: this.activeModel.id, signal }),
      signal,
    );
    const iterator = stream[Symbol.asyncIterator]();
    let text = "";
    for (;;) {
      const next = await raceAbort(() => iterator.next(), signal);
      if (next.done) break;
      const content = next.value.choices?.[0]?.delta?.content;
      if (typeof content === "string") text += content;
    }
    return text.trim();
  }

  /** The agent:get-quests answer: the tree, with running marked on a side
   *  whose answer is running. Answered while the loop is busy too. */
  private questInfos(): QuestInfo[] {
    const infos = this.quests.infos(this.conversation.get());
    for (const info of infos) {
      if (this.sides.get(info.id)?.running) info.running = true;
    }
    return infos;
  }

  /** The active quest's last finished prompt: the last prompt message but the
   *  running turn's (its answer has not ended). Null when none finished. */
  private lastFinishedPromptId(): string | null {
    const messages = this.conversation.get();
    for (let i = messages.length - 1; i >= 0; i--) {
      const id = promptIdOf(messages[i]!);
      if (id !== null && id !== this.runningPromptId) return id;
    }
    return null;
  }

  /** The tools a panel side gets and the access its answers run with. A side
   *  is read-only whatever main's mode is, and as confined as main's mode:
   *  terminal-only main means no tools at all; jailed main keeps the side
   *  inside the same jail. The filter is the loop's own (toolBlocked). */
  private sideAccess(): { tools: ToolDefinition[]; options: RunAccess } {
    const mode = this.mainAccess;
    // Terminal-only main: no tools at all — stricter than the suggest_command
    // a terminal-only run keeps, because a side must not stage commands at
    // the user's live shell from the background.
    if (mode.terminalOnly) return { tools: [], options: { terminalOnly: true } };
    // Never suggest_command: it stages at your prompt through main's bus, in
    // the middle of whatever main is doing.
    const all = this.getTools().filter((t) => t.name !== "suggest_command");
    if (mode.jail) {
      // Read-only and jailed together: both filters apply, and shell tools
      // stay out (no sandbox is both read-only and confined to the jail, so
      // bash is the stricter absence).
      return {
        tools: all.filter((t) => !toolBlocked(t, { readOnly: true, jail: mode.jail })),
        options: { readOnly: true, jail: mode.jail },
      };
    }
    // Read-only as a read-only query filters it, plus the jail's escape
    // tools: a side never delegates or types into the user's live shell.
    return {
      tools: all.filter((t) => !toolBlocked(t, { readOnly: true }) && !JAIL_ESCAPES.has(t.name)),
      options: { readOnly: true },
    };
  }

  /** The system prompt a side gets: the one main's queries use — the last
   *  run's own when it replaced it, else the built one. The child host adds
   *  the mode section for the access the side runs with. */
  private sideSystemPrompt(): string {
    return this.mainAccess.systemPrompt ?? (this.handlers.call("system-prompt:build") as string);
  }

  /** Start a panel side: a quest of the active quest, forked at its last
   *  finished prompt, then `text` asked in it on its own child host,
   *  read-only. Allowed while main is answering — that is the point.
   *  `requestId` is echoed in agent:side-started so the starter can bind
   *  the side to this start. */
  private async sideStart(text: string, requestId?: string): Promise<void> {
    if (this.disposed) return;
    // The fork point is fixed now, before any await: main may finish its turn
    // while the child host is being created.
    const quest = this.quests.startSide(this.conversation.get(), this.lastFinishedPromptId());
    const access = this.sideAccess();
    let host: SideHost;
    try {
      // Loaded on first use: the runtime imports this loop, so a static
      // import would be a cycle.
      const { createSideHost } = await import("./side-quest.js");
      host = await createSideHost({
        cwd: (this.handlers.call("cwd") as string | undefined) || process.cwd(),
        llmClient: this.llmClient,
        model: this.activeModel,
        endpoint: this.activeEndpoint,
        tools: access.tools,
        toolMode: this.settings().toolMode ?? "api",
      });
    } catch (e) {
      this.quests.drop(quest.id);
      throw e;
    }
    if (this.disposed) {
      this.quests.drop(quest.id);
      await host.dispose().catch(() => {});
      return;
    }
    const controller = new AbortController();
    this.sides.set(quest.id, { host, access: access.options, controller, running: true });
    // The child host's own bus, so a panel can attach a renderer to it, and
    // the question — not yet in the quest's prompts at this point. The side
    // is already marked running: its first answer starts now.
    this.bus.emit("agent:side-started", { id: quest.id, bus: host.bus, text, ...(requestId ? { requestId } : {}) });
    await this.sideAnswer(quest.id, text, controller);
  }

  /** A follow-up question in a side, continuing its history. Refused while
   *  that side's answer is still running. */
  private async sideAsk(id: string, text: string): Promise<void> {
    const side = this.sides.get(id);
    if (!side || !this.quests.get(id)) {
      this.bus.emit("ui:error", { message: "No such side quest." });
      return;
    }
    if (side.running) {
      this.bus.emit("ui:error", { message: "That side quest is still running." });
      return;
    }
    await this.sideAnswer(id, text);
  }

  /** One answer in a side: ask on its child host, keep the resulting messages
   *  in its quest, and emit agent:side-done when the answer ends. */
  private async sideAnswer(id: string, text: string, started?: AbortController): Promise<void> {
    const side = this.sides.get(id);
    const quest = this.quests.get(id);
    if (!side || !quest) return;
    const controller = started ?? new AbortController();
    side.running = true;
    side.controller = controller;
    let error: string | undefined;
    try {
      const result = await side.host.answer(text, {
        history: quest.messages,
        systemPrompt: this.sideSystemPrompt(),
        ...(this.mainAccess.appendSystemPrompt ? { appendSystemPrompt: this.mainAccess.appendSystemPrompt } : {}),
        ...side.access,
        reasoningParams: this.reasoningParams(),
        signal: controller.signal,
      });
      error = result.error;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      // The quest's copy is updated after every answer, so the tree and a
      // later switch see the messages — send-shaped, so no dangling tool calls.
      try {
        quest.messages = side.host.messages();
      } catch { /* the host is already gone */ }
      side.running = false;
      side.controller = null;
      // The side's answer ended — finished, failed or cancelled: save the tree.
      this.persistConversation();
      this.bus.emit("agent:side-done", { id, ...(error ? { error } : {}) });
    }
  }

  /** Retire a side's child host: its running answer cancelled first, then the
   *  host disposed, and the side out of the map. */
  private retireSide(id: string): void {
    const side = this.sides.get(id);
    if (!side) return;
    this.sides.delete(id);
    side.controller?.abort();
    void side.host.dispose().catch(() => {});
  }

  /** Cancel and retire the sides of quests the tree no longer holds — a
   *  rewind, a reset or a restore dropped them. */
  private dropSidesOutside(before: Set<string>): void {
    for (const id of before) {
      if (!this.quests.get(id)) this.retireSide(id);
    }
  }

  // ── Saved conversations (resume) ──────────────────────────

  /** A fresh tree starts a new saved conversation: a new id, and no key,
   *  folder or creation time until its first prompt. */
  private freshConversation(): void {
    this.conversationId = randomUUID();
    this.conversationKey = undefined;
    this.conversationFolder = undefined;
    this.conversationCreatedAt = undefined;
    this.saveErrorShown = false;
  }

  /** The listing metadata of the current tree, or null when it has no prompt
   *  yet: prompts over all quests, the sidequest count, and the first
   *  prompt's text. */
  private conversationMeta(): { firstPrompt: string; prompts: number; sidequests: number } | null {
    const infos = this.quests.infos(this.conversation.get());
    const prompts = infos.reduce((n, q) => n + q.prompts.length, 0);
    if (prompts === 0) return null;
    return {
      firstPrompt: infos.find((q) => q.prompts.length > 0)?.prompts[0]?.text ?? "",
      prompts,
      sidequests: infos.filter((q) => q.id !== "main").length,
    };
  }

  /** Save the conversation tree to disk, once it has at least one prompt.
   *  Called after a turn of main ends (finished, failed or cancelled), after
   *  a quest start or switch, and after a side's answer ends. Errors never
   *  break a turn: one ui:error per conversation, then silence. */
  private persistConversation(): void {
    if (!this.saveConversations || this.conversationFolder === undefined) return;
    try {
      const meta = this.conversationMeta();
      if (!meta) return; // no prompt yet: nothing to save
      saveConversation({
        version: 1,
        id: this.conversationId,
        folder: this.conversationFolder,
        ...(this.conversationKey !== undefined ? { key: this.conversationKey } : {}),
        createdAt: this.conversationCreatedAt ?? Date.now(),
        updatedAt: Date.now(),
        ...meta,
        tree: this.quests.toJSON(this.conversation.get()),
      });
    } catch (e) {
      if (this.saveErrorShown) return;
      this.saveErrorShown = true;
      this.bus.emit("ui:error", {
        message: `Could not save the conversation: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  /** The agent:get-conversations answer: the saved conversations of `folder`
   *  (default: the loop's cwd), newest first, at most 30, without the one
   *  open here. A broken store answers an empty list, never an error. */
  private conversationInfos(folder: string | undefined, key: string | undefined): ConversationInfo[] {
    const dir = folder ?? ((this.handlers.call("cwd") as string | undefined) || process.cwd());
    try {
      return listConversations(dir, {
        ...(key !== undefined ? { key } : {}),
        exclude: this.conversationId,
      });
    } catch {
      return [];
    }
  }

  /** Resume a saved conversation of the current folder. The current
   *  conversation is saved before it is replaced, and its running sides are
   *  cancelled and retired, as a reset does; then the saved tree is loaded
   *  and its active quest shown. Refused while ash is busy. A file that
   *  cannot be loaded changes nothing — it is read and validated first. */
  private resumeConversation(id: string): void {
    if (this.busy()) {
      this.bus.emit("ui:error", { message: "Cannot resume a conversation while the agent is answering." });
      return;
    }
    const folder = (this.handlers.call("cwd") as string | undefined) || process.cwd();
    let record: SavedConversation;
    let tree: QuestTree;
    try {
      record = loadConversation(folder, id);
      tree = QuestTree.fromJSON(record.tree);
    } catch (e) {
      this.bus.emit("ui:error", {
        message: `Cannot resume that conversation: ${e instanceof Error ? e.message : String(e)}`,
      });
      return;
    }
    // The current conversation is saved before it is replaced; its running
    // sides are cancelled and retired, as a reset does.
    this.persistConversation();
    const before = new Set(this.quests.all().map((q) => q.id));
    this.quests = tree;
    this.dropSidesOutside(before);
    this.compare.drop();
    this.conversation = new LiveView(this.handlers, this.instanceId);
    this.conversation.replaceMessages(structuredClone(tree.active.messages));
    this.fileReadCache.clear();
    this.lastProjectSkillNames.clear();
    // Later saves update the same file.
    this.conversationId = record.id;
    this.conversationKey = record.key;
    this.conversationFolder = record.folder;
    this.conversationCreatedAt = record.createdAt;
    this.saveErrorShown = false;
    // Where the resumed conversation stands, so the shell can show it.
    const messages = this.conversation.get();
    const lastPrompt = promptsIn(messages).at(-1)?.text;
    const lastAnswer = lastAnswerText(messages);
    this.bus.emit("agent:conversation-resumed", {
      id: record.id,
      firstPrompt: record.firstPrompt,
      prompts: record.prompts,
      sidequests: record.sidequests,
      ...(lastPrompt !== undefined ? { lastPrompt } : {}),
      ...(lastAnswer !== undefined ? { lastAnswer } : {}),
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancel();
    // Running sides are cancelled first, then their hosts disposed.
    const sideDisposals: Array<Promise<void>> = [];
    for (const side of this.sides.values()) {
      side.controller?.abort();
      sideDisposals.push(side.host.dispose().catch(() => {}));
    }
    this.sides.clear();
    const compareDisposal = this.compare.dispose();
    this.unwire();
    await this.activeRun;
    await this.summaryRun;
    await Promise.all(sideDisposals);
    await compareDisposal;
    if (this.usedJail) stopJailWorkers();
  }

  kill(): void {
    void this.dispose();
  }

  private cancel(): void {
    this.abortController?.abort();
  }

  /** Busy answering or writing a sidequest summary: queries, starts, switches
   *  and rewinds are refused; agent:get-quests still answers. */
  private busy(): boolean {
    return this.activeRun !== null || this.summaryRun !== null;
  }

  /** Levels the active model offers (its declared list, else the default ladder). */
  private thinkingLevels(): string[] {
    return this.activeModel.reasoningLevels ?? DEFAULT_REASONING_LEVELS;
  }

  /** The user's preference: a level this session set (a key's, /thinking
   *  without persist), else settings.json, else what the engine started on. */
  private thinkingPreference(): string {
    return this.sessionThinking ?? this.settings().thinkingLevel ?? this.thinkingLevel;
  }

  /** The level sent to `model` for this request: the run's own when it has
   *  one, else the user's preference. */
  private thinkingLevelFor(model: Model): string {
    return effectiveReasoningLevel(this.runState?.options.thinking ?? this.thinkingPreference(), model.reasoningLevels);
  }

  /** Thinking params for `model` on `endpoint` at the preferred level: the
   *  level fitted to the model's declared levels, built by the endpoint's
   *  hook when it has one. */
  private reasoningParamsFor(model: Model, endpoint: ModelEndpoint | undefined, preferred: string): Record<string, unknown> {
    if (model.reasoning === false) return {};
    if (model.supportsReasoningEffort === false) return {};
    const build = endpoint?.buildReasoningParams;
    const level = effectiveReasoningLevel(preferred, model.reasoningLevels);
    if (build) return build(level);
    if (level === "off") return {};
    // Undeclared models keep the old clamp; declared levels are already valid.
    const effort = level === "xhigh" && !model.reasoningLevels ? "high" : level;
    return { reasoning_effort: effort };
  }

  private reasoningParams(): Record<string, unknown> {
    return this.reasoningParamsFor(
      this.activeModel,
      this.activeEndpoint,
      this.runState?.options.thinking ?? this.thinkingPreference(),
    );
  }


  /** Resume-stable conversation id from the frontend (e.g. ashi); undefined
   *  when the frontend tracks no session. */
  private currentSessionId(): string | undefined {
    try {
      const id = this.handlers.call("session:current-id");
      return typeof id === "string" && id ? id : undefined;
    } catch {
      return undefined;
    }
  }

  private resolveEndpoint(m: Model): ModelEndpoint | undefined {
    try {
      return this.handlers.call("agent:resolve-endpoint", { provider: m.provider, id: m.id }) as ModelEndpoint | undefined;
    } catch {
      return undefined;
    }
  }

  private pullModels(): Model[] {
    try {
      return (this.handlers.call("agent:get-models") as Model[]) ?? [];
    } catch {
      return [];
    }
  }

  private emitIdentity(): void {
    const m = this.activeModel;
    this.bus.emit("agent:info", {
      name: "ash",
      version: PACKAGE_VERSION,
      model: m.id,
      provider: m.provider,
      contextWindow: m.contextWindow,
    });
  }

  /**
   * Run compaction via the `conversation:compact` handler. After any
   * compaction, emit `conversation:after-compact` so listeners
   * (metrics, UI, agent-awareness notes) can react.
   */
  private async compactWithHooks(
    target: number,
    keepRecent?: number,
    force?: boolean,
    strategy?: BusEvents["context:compact"]["strategy"],
  ): Promise<CompactResult | null> {
    const stats = (await this.handlers.call("conversation:compact", {
      target,
      keepRecent,
      force: !!force,
      strategy,
    })) as CompactResult | null;
    if (stats) {
      this.bus.emit("conversation:after-compact", {
        beforeTokens: stats.before,
        afterTokens: stats.after,
        evictedCount: stats.evictedCount,
      });
    }
    return stats;
  }

  private isContextOverflow(e: unknown): boolean {
    if (!(e instanceof Error)) return false;
    // Match the specific error codes providers use, or unambiguous phrases.
    // Bare "token"/"context" match too broadly (auth errors, model-name
    // mismatches, etc.) and caused infinite-no-op retry loops.
    const code = (e as any).code;
    if (code === "context_length_exceeded" || code === "string_above_max_length") return true;
    const msg = e.message.toLowerCase();
    return (
      msg.includes("context length") ||
      msg.includes("context window") ||
      msg.includes("maximum context") ||
      msg.includes("prompt is too long") ||
      msg.includes("input is too long") ||
      msg.includes("too many tokens") ||
      msg.includes("reduce the length")
    );
  }

  /** Check if an error is retryable (transient). */
  private isRetryable(e: unknown): boolean {
    if (!(e instanceof Error)) return false;
    const proxyError = e as Error & { type?: string; error?: { retryable?: unknown } };
    if (proxyError.type === "codex_proxy_error" && llmErrorStatus(e) !== undefined
        && typeof proxyError.error?.retryable === "boolean") {
      return proxyError.error.retryable;
    }
    const msg = e.message.toLowerCase();

    // Network errors
    if (msg.includes("econnreset") || msg.includes("econnrefused") ||
        msg.includes("etimedout") || msg.includes("fetch failed") ||
        msg.includes("network") || msg.includes("socket hang up")) {
      return true;
    }

    // A stream cut mid-response: undici raises TypeError("terminated") when the
    // server or a proxy closes the connection; LiteLLM gateways report the same as
    // "APIConnectionError ... Connection closed".  Nothing from a cut stream has
    // been recorded or executed (the assistant message and its tool calls are
    // recorded after the stream completes), so re-sending the request is safe
    // and keeps the run's earlier steps.
    if (msg === "terminated" || msg.includes("other side closed") ||
        msg.includes("connection closed") || msg.includes("apiconnectionerror")) {
      return true;
    }

    // HTTP status-based (OpenAI SDK includes status in error)
    const status = llmErrorStatus(e);
    if (status === 429 || status === 500 || status === 502 || status === 503 || status === 529) {
      return true;
    }

    return false;
  }

  /** Extract retry delay from error headers or use exponential backoff. */
  private getRetryDelay(e: unknown, attempt: number): number {
    // Check for Retry-After header (OpenAI SDK exposes headers)
    const proxyRetryAfter = (e as any).type === "codex_proxy_error" ? (e as any).error?.retry_after : undefined;
    const headers = (e as any).headers ?? {};
    if (headers) {
      const retryAfter = headers["retry-after"] ?? headers.get?.("retry-after") ?? proxyRetryAfter;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        // Invalid/overflowing timers fire immediately in Node, defeating backoff.
        if (Number.isFinite(delay) && delay >= 0 && delay <= 2_147_483_647) return delay;
      }
    }

    // Exponential backoff: 1s, 2s, 4s, 8s, capped at 30s
    return Math.min(1000 * Math.pow(2, attempt), 30_000);
  }

  /** Format an error with provider context for user-facing display. */
  private formatError(e: unknown): string {
    const raw = e instanceof Error ? e.message : String(e);
    const status = llmErrorStatus(e);
    const model = this.activeModel.id;
    const baseURL = (this.llmClient as any).config?.baseURL;
    const provider = this.activeModel.provider;

    // Connection errors — most likely misconfigured provider
    if (raw.includes("ECONNREFUSED") || raw.includes("ECONNRESET") ||
        raw.includes("ETIMEDOUT") || raw.includes("fetch failed") ||
        raw.includes("socket hang up")) {
      const target = baseURL ?? provider ?? "provider";
      return `Could not connect to ${target} (${raw}). Check that the API endpoint is reachable.`;
    }

    // Explicit signals only — bare "auth" hit "author" in echoed API params.
    if (status === 401 || status === 403 ||
        /\b(unauthorized|authentication|api[-_ ]?key|invalid[-_ ]?token)\b/i.test(raw)) {
      return `Authentication failed for ${provider ?? "provider"} (model: ${model}). Check your API key.`;
    }

    // Model not found
    if (status === 404) {
      return `Model "${model}" not found at ${provider ?? baseURL ?? "provider"}. Check the model name.`;
    }

    // Rate limit (after retries exhausted)
    if (status === 429) {
      return `Rate limited by ${provider ?? "provider"} (model: ${model}). Try again in a moment.`;
    }

    // Generic with context
    const context = provider ? ` (${provider}, model: ${model})` : ` (model: ${model})`;
    return `${raw}${context}`;
  }

  /**
   * Register named handlers that extensions can advise.
   * Only high-power use cases where multiple extensions compose.
   */
  private registerHandlers(): void {
    const h = this.handlers;

    // Advisable so extensions can inject fallback parsers without
    // subclassing the protocol.
    h.define("tool-protocol:extract-calls", (args: {
      text: string;
      streamedCalls: ProtocolPendingToolCall[];
    }) => this.toolProtocol.extractToolCalls(args.text, args.streamedCalls));

    // System prompt: static identity + behavioral instructions. Extensions can
    // use registerInstruction() for a managed section, advise system-prompt:identity
    // to replace the kernel identity, advise system-prompt:frontend to describe their
    // surface high in the prompt, or advise system-prompt:build directly for full control.
    h.define("system-prompt:identity", () => STATIC_IDENTITY);
    h.define("system-prompt:build", () => {
      // The active frontend's surface goes right after the identity; omitted if none.
      const frontend = ((this.handlers.call("system-prompt:frontend") as string) ?? "").trim();
      const parts: string[] = [this.handlers.call("system-prompt:identity") as string];
      if (frontend) parts.push(frontend);
      parts.push(STATIC_GUIDE);

      if (this.ambientContext) {
        // Global behavioral rules (~/.agent-sh/AGENTS.md) — persistent agent memory
        const agentsMd = loadGlobalAgentsMd();
        if (agentsMd) parts.push(agentsMd);

        // Global skills — stable across cwd changes, cacheable with the system prompt
        const globalSkills = discoverGlobalSkills();
        const skillsBlock = formatSkillsBlock(globalSkills);
        if (skillsBlock) parts.push(skillsBlock);

        // Project conventions + project skills — stable within a cwd.
        // Placed here so they enter the provider's prompt cache with the
        // system prompt, and only re-materialize when cwd changes invalidate
        // cachedSystemPrompt in executeLoop.
        const projectStatic = buildStaticByCwd(this.handlers.call("cwd") as string);
        if (projectStatic) parts.push(projectStatic);
      }

      const extensionSections = this.buildExtensionSections();
      if (extensionSections.length > 0) {
        parts.push("# Extension Instructions\n\n" + extensionSections.join("\n\n"));
      }

      if (this.activeModel.modalities?.includes("image")) {
        parts.push(
          "# Image Support\n\n"
          + "This model supports image input. When you need visual information, "
          + "you can read image files (PNG, JPEG, GIF, WebP) with read_file — "
          + "they will be shown to you directly. Use this to inspect screenshots, "
          + "diagrams, UI mockups, charts, or any visual content relevant to the task.",
        );
      }

      return parts.join("\n\n");
    });

    // ── Orthogonal core-state accessors ──────────────────────────
    // Each handler exposes one cohesive piece of core-owned runtime
    // state. Extensions compose whichever they need — core doesn't
    // decide the aggregation shape. Adding a new handler here should
    // only happen for state the core genuinely owns (not state that
    // an extension could track by listening to events).

    h.define("agent:get-model", () => ({
      model: this.activeModel.id,
      provider: this.activeModel.provider,
      thinkingLevel: this.thinkingPreference(),
      contextWindow: this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    }));

    h.define("agent:get-tokens", () => {
      const contextWindow = this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const promptTokens = this.conversation.estimatePromptTokens();
      return {
        active: this.conversation.estimateTokens(),
        peak: this.peakConversationTokens,
        cumulativeCompacted: this.cumulativeCompactedTokens,
        promptTokens,
        contextPercent: Math.round((promptTokens / contextWindow) * 100),
      };
    });

    h.define("agent:get-counters", () => ({
      queryCount: this.queryCount,
      totalToolCalls: this.totalToolCalls,
      totalToolErrors: this.totalToolErrors,
      totalResolutions: this.totalResolutions,
      totalLoopIterations: this.totalLoopIterations,
      errorRate: this.totalToolCalls > 0
        ? Math.round((this.totalToolErrors / this.totalToolCalls) * 100)
        : 0,
    }));

    h.define("agent:get-timing", () => ({
      startedAt: this.sessionStartTime,
      elapsedSeconds: Math.round((Date.now() - this.sessionStartTime) / 1000),
    }));

    h.define("agent:get-tool-stats", () =>
      [...this.toolCallCounts.entries()]
        .map(([name, counts]) => ({
          name,
          total: counts.success + counts.error,
          success: counts.success,
          error: counts.error,
        }))
        .sort((a, b) => b.total - a.total));

    h.define("agent:get-file-read-cache", () =>
      [...this.fileReadCache.entries()].map(([p, s]) => ({
        path: p,
        offset: s.offset,
        limit: s.limit ?? null,
        mtimeMs: s.mtimeMs,
      })));

    h.define("agent:get-recent-errors", () => ({
      byTool: [...this.lastErrorByTool.entries()].map(([tool, error]) => ({ tool, error })),
      byFile: [...this.lastErrorByFile.entries()].map(([file, error]) => ({ file, error })),
    }));

    h.define("agent:get-compaction-state", () => {
      const contextWindow = this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const ratio = this.settings().autoCompactThreshold ?? 0.5;
      return {
        count: this.compactionCount,
        autoCompactThreshold: ratio,
        autoCompactThresholdTokens: Math.floor((contextWindow - RESPONSE_RESERVE) * ratio),
      };
    });

    h.define("agent:get-self", () => this);

    // dynamic-context:build / query-context:build are defined in the core
    // kernel (src/core/index.ts). ash consumes them via the envelope wrapping
    // in streamResponse + handleQuery; other backends may ignore.

    // Full control over what the LLM sees: takes messages[], returns messages[].
    // Default: pass through. Extensions can advise to compact, summarize,
    // filter, reorder, inject — whatever strategy fits.
    h.define("conversation:prepare", (messages: unknown[]) => messages);

    // ── Conversation primitives for compaction strategies ─────────
    // Canonical array (link/replace index space), not forLLM().
    h.define("conversation:get-messages", () => this.conversation.get());
    // The conversation as the next model request would send it — dangling
    // tool calls stubbed, orphan results dropped — meta kept. A panel side's
    // child host hands its messages back this way, to be stored in its quest.
    h.define("conversation:get-send-messages", () => this.conversation.forLLM());
    h.define("conversation:replace-messages", (msgs: unknown[]) => {
      this.conversation.replace(msgs as ReturnType<typeof this.conversation.get>);
    });
    h.define("conversation:estimate-tokens", () => this.conversation.estimateTokens());
    h.define("conversation:estimate-prompt-tokens", () => this.conversation.estimatePromptTokens());
    h.define("conversation:link", (index: number, entryId: string) => this.conversation.link(index, entryId));

    h.define("conversation:compact", (opts: {
      target?: number;
      keepRecent?: number;
      force?: boolean;
      strategy?:
        | { kind: "two-tier-pin"; target: number; keepRecent?: number; force?: boolean }
        | { kind: "rewind"; toIndex: number }
        | { kind: "replace"; messages: unknown[] };
    }) => {
      const strategy = opts.strategy;
      if (strategy?.kind === "rewind" || strategy?.kind === "replace") {
        const before = this.conversation.estimatePromptTokens();
        const beforeLen = this.conversation.get().length;
        const next = strategy.kind === "rewind"
          ? this.conversation.get().slice(0, strategy.toIndex)
          : (strategy.messages as ReturnType<LiveView["get"]>);
        this.conversation.replace(next);
        const after = this.conversation.estimatePromptTokens();
        const afterLen = this.conversation.get().length;
        return { before, after, evictedCount: Math.max(0, beforeLen - afterLen) } as CompactResult;
      }
      return null;
    });

    // Inject a system note mid-loop — used by extensions (subagents,
    // peer messages) to deliver async results into the next iteration.
    h.define("conversation:inject-note", (text: string) => {
      this.conversation.addSystemNote(text);
      this.bus.emit("conversation:message-appended", { role: "system", content: text });
    });

    // Fires on user-abort; extensions advise per tool name for cleanup.
    h.define("tool:cancel", (_ctx: {
      name: string;
      args: Record<string, unknown>;
      reason: "user-aborted";
    }) => {});

    // Hosts may inject a dispatcher before constructing the loop.
    if (!h.hasBase?.("tool:dispatch")) {
      h.define("tool:dispatch", ({ name, args, tool, onChunk, context }: AgentToolDispatchInput) =>
        h.hasBase?.(`tool:${name}`)
          ? this.toolRegistry.call(name, args, onChunk, context)
          : tool.execute(args, onChunk, context));
    }

    // Wraps each tool call: permission → execute → emit events.
    h.define("tool:execute", async (ctx: {
      name: string; id: string;
      args: Record<string, unknown>;
      tool: ToolDefinition;
      onChunk?: (chunk: string) => void;
      batchIndex?: number;
      batchTotal?: number;
      signal: AbortSignal;
      telemetry?: boolean;
      attribution?: boolean;
    }) => {
      const { name, id, args, tool, signal } = ctx;
      const telemetry = ctx.telemetry !== false;

      // Validate required input fields before display/permission/execute.
      // Some models emit wrong arg names (e.g. `file_path` instead of `path`),
      // and downstream helpers assume required strings are present.
      const schema = tool.input_schema as { required?: unknown; properties?: Record<string, { type?: string }> } | undefined;
      const required = Array.isArray(schema?.required) ? schema!.required as string[] : [];
      const missing = required.filter((k) => args[k] === undefined || args[k] === null);
      if (missing.length > 0) {
        const msg = `Missing required argument(s): ${missing.join(", ")}. Expected: ${required.join(", ")}. Received: ${Object.keys(args).join(", ") || "(none)"}`;
        if (telemetry) this.bus.emit("agent:tool-call", { tool: name, args });
        return { content: msg, exitCode: 1, isError: true };
      }

      if (this.readOnlyBlocked(tool)) {
        const content = this.terminalOnlyRun()
          ? `Terminal-only mode: ${name} is unavailable; this run has no tools. ` +
            "Answer from the terminal history, and use suggest_command for a command the user should run."
          : this.jailRun()
            ? `Jailed mode: ${name} is unavailable because it could act outside the project. ` +
              "Use bash and the file tools inside the project, and suggest_command for anything else."
            : `Read-only mode: ${name} is unavailable because this run has no write access. ` +
              "Inspect with read-only tools, and use suggest_command for changes the user should run.";
        if (telemetry) this.bus.emit("agent:tool-call", { tool: name, args });
        return { content, exitCode: 1, isError: true };
      }

      // A jail refusal goes through the display events like a failed call,
      // so you see what the jail stopped.
      const escape = this.jailEscape(tool, args);

      const display = tool.getDisplayInfo?.(args) ?? { kind: "execute" as const };
      let onChunk: ((chunk: string) => void) | undefined;
      let toolCtx: ToolExecutionContext = {
        signal,
        ...(this.readOnlyRun() ? { readOnly: true } : {}),
        ...(this.jailRun() ? { jail: this.jailRun() } : {}),
      };
      if (telemetry) {
        const label = tool.displayName ?? name;
        this.bus.emit("agent:tool-started", {
          title: typeof args.description === "string" ? `${label}: ${args.description}` : label,
          name,
          toolCallId: id,
          kind: display.kind, icon: display.icon, locations: display.locations, rawInput: args,
          displayDetail: tool.formatCall?.(args),
          sourceLanguage: display.sourceLanguage,
          batchIndex: ctx.batchIndex, batchTotal: ctx.batchTotal,
        });
        this.bus.emit("agent:tool-call", { tool: name, args });

        // Use ctx.onChunk so advisors can wrap the streaming callback.
        onChunk = tool.showOutput !== false ? ctx.onChunk : undefined;
        if (this.compositor) {
          toolCtx = {
            signal,
            ...(this.readOnlyRun() ? { readOnly: true } : {}),
            ...(this.jailRun() ? { jail: this.jailRun() } : {}),
            ui: createToolUI(this.bus, this.compositor.surface("agent")),
          };
        }
      }
      let result: Awaited<ReturnType<typeof tool.execute>>;
      try {
        if (escape) throw new JailRefusal(escape);
        result = await raceAbort(() => {
          if (ctx.attribution !== false && tool.modifiesFiles && this.runState) {
            this.runState.result.mutatingToolExecuted = true;
          }
          return this.handlers.call("tool:dispatch", {
            name, args, tool, onChunk, context: toolCtx,
          } satisfies AgentToolDispatchInput);
        }, signal);
        if (!result) throw new Error(`Tool "${name}" returned no result`);
      } catch (err) {
        if (signal.aborted) {
          try { this.handlers.call("tool:cancel", { name, args, reason: "user-aborted" }); } catch {}
        }
        if (!signal.aborted && !(err instanceof JailRefusal) && this.runState?.options.throwToolErrors) throw err;
        const message = err instanceof Error ? err.message : String(err);
        result = err instanceof JailRefusal
          ? { content: message, exitCode: 1, isError: true, display: { summary: "blocked by the jail" } }
          : { content: message, exitCode: 1, isError: true };
      }

      if (tool.modifiesFiles && typeof args.path === "string" && !result.isError) {
        const absPath = path.resolve((this.handlers.call("cwd") as string) ?? process.cwd(), args.path);
        this.fileReadCache.delete(absPath);
      }

      if (telemetry) {
        const resultDisplay = result.display ?? tool.formatResult?.(args, result);

        // Emit completion events (via transform pipe so extensions can override)
        this.bus.emitTransform("agent:tool-completed", {
          toolCallId: id, exitCode: result.exitCode,
          rawOutput: result.content, kind: display.kind,
          resultDisplay,
        });
        this.bus.emit("agent:tool-output", {
          tool: name, output: contentText(result.content), exitCode: result.exitCode,
        });
      }

      return result;
    });
  }

  private async handleQuery(query: string, options: RunOptions, controller: AbortController): Promise<AgentRunResult> {
    const { images } = options;
    const result: AgentRunResult = {
      runId: options.runId ?? randomUUID(), stopReason: "completed", text: "", finalText: "",
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      iterations: 0, messages: [], mutatingToolExecuted: false,
    };
    this.runState = { options, result };
    // Remember the access this run has: a panel side started now or later
    // inherits it (read-only always, and as confined as this is).
    this.mainAccess = {
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(options.terminalOnly ? { terminalOnly: true } : {}),
      ...(options.jail ? { jail: options.jail } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt ? { appendSystemPrompt: options.appendSystemPrompt } : {}),
    };
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted || this.disposed) onAbort();
    this.abortController = controller;
    const signal = controller.signal;
    // Each loop iteration adds an abort listener (via OpenAI SDK stream);
    // disable the limit — long-running tool loops can easily exceed any cap.
    setMaxListeners(0, signal);

    this.queryCount++;
    let responseText = "";
    const compareTicket = options.compareTicket ?? null;
    let compareFailure: string | undefined;

    try {
      this.bus.emit("agent:query", { query });
      this.bus.emit("agent:processing-start", {});
      if (signal.aborted) return result;
      if (options.history) {
        this.conversation = new LiveView(this.handlers, this.instanceId);
        this.conversation.replaceMessages(structuredClone(options.history));
        this.fileReadCache.clear();
      }
      // Per-query producers (shell events + any extension-registered
      // per-query signals) produce content that gets frozen into this
      // user message inside <query_context>, distinguishing it from the
      // per-request <dynamic_context> wrapped on the trailing message.
      const queryContext = ((this.handlers.call("query-context:build", {
        terminalOnly: options.terminalOnly === true,
        ...(options.agent !== undefined ? { agent: options.agent } : {}),
        ...(options.historyEnabled === false ? { history: false } : {}),
        ...(options.jail ? { jail: options.jail } : {}),
      }) as string) ?? "").trim();
      const userContent = queryContext
        ? `<query_context>\n${queryContext}\n</query_context>\n\n${query}`
        : query;
      // A summary written on the switch into this quest rides in front of its
      // next prompt, before any query_context block, and is used once. The
      // stored meta.prompt stays the typed text only.
      const pendingSummary = this.quests.active.pendingSummary;
      const content = pendingSummary
        ? `<sidequest_summary>\n${pendingSummary}\n</sidequest_summary>\n\n${userContent}`
        : userContent;
      if (pendingSummary) this.quests.active.pendingSummary = null;

      // Fail closed: an image sent to a non-vision model errors and leaves an
      // unsendable message poisoning history, so require declared image support.
      let userImages = images?.length ? images : undefined;
      if (userImages && !this.activeModel.modalities?.includes("image")) {
        this.bus.emit("ui:info", { message: `Current model has no declared image support — ${userImages.length} image(s) dropped.` });
        userImages = undefined;
      }

      // The second agent of a compare question starts from this conversation
      // as it was before the question — snapshot it before the message lands.
      const compareHistory = compareTicket ? structuredClone(this.conversation.forLLM()) : null;
      this.conversation.addUserMessage(content, userImages);
      // The typed prompt, to go back to it later (agent:get-prompts), and the
      // running turn's mark: a panel side forks before it, not at it.
      const added = this.conversation.get().at(-1);
      if (added) {
        const promptId = randomUUID();
        added.meta = { ...added.meta, promptId, prompt: query };
        this.runningPromptId = promptId;
        // The conversation's first prompt fixes what its saved file keeps:
        // the agent mode's key (agent:submit `key`), the folder (the cwd
        // now) and the creation time.
        if (this.conversationFolder === undefined) {
          this.conversationFolder = (this.handlers.call("cwd") as string | undefined) || process.cwd();
          this.conversationCreatedAt = Date.now();
          this.conversationKey = options.key;
        }
      }
      options.onMessage?.({ role: "user", content: query });
      this.bus.emit("conversation:message-appended", { role: "user", content: query });

      if (compareTicket && compareHistory) {
        // Hand over synchronously: the services the second agent reads (this
        // run's thinking level, its access) are this run's only until the
        // first await. query-context:build already ran once, here — the
        // second agent gets the same text and does not build its own.
        try {
          this.compare.answer(compareTicket, {
            history: compareHistory,
            text: content,
            systemPrompt: options.systemPrompt ?? (this.handlers.call("system-prompt:build") as string),
            ...(options.appendSystemPrompt ? { appendSystemPrompt: options.appendSystemPrompt } : {}),
          });
        } catch (e) {
          compareTicket.failed(e instanceof Error ? e.message : String(e));
        }
      }

      responseText = await this.executeLoop(signal);
    } catch (e) {
      if (!signal.aborted) {
        if (process.env.DEBUG && e instanceof Error) console.error("[agent-sh] query failed:\n" + e.stack);
        const msg = this.formatError(e);
        compareFailure = msg;
        result.stopReason = "failed";
        result.error = options.rawErrors ? (e instanceof Error ? e.message : String(e)) : msg;
        this.bus.emit("agent:error", { message: msg });
      }
    } finally {
      // A compare ticket the second agent never took is settled here: the
      // question was cancelled or failed before its context was built.
      if (compareTicket?.pending) {
        if (signal.aborted) compareTicket.cancelled();
        else compareTicket.failed(compareFailure ?? "The question failed before the second agent could start.");
      }
      this.acceptingSteer = false;
      options.signal?.removeEventListener("abort", onAbort);
      if (signal.aborted) result.stopReason = "cancelled";
      result.messages = this.wireHistory();
      responseText = result.text;
      this.runState = null;
      this.runningPromptId = null;
      // A turn of main ended — finished, failed or cancelled: save the tree.
      this.persistConversation();
      if (this.steerQueue.length > 0) {
        const texts = this.steerQueue.map((m) => m.text);
        const ids = this.steerQueue.map((m) => m.id);
        this.steerQueue = [];
        this.bus.emit("agent:steer-dropped", { texts, ids, reason: "aborted" });
      }

      if (signal.aborted && signal.reason !== "silent") {
        this.bus.emit("agent:cancelled", {});
      }
      // Ensure any buffered text in the stream transform pipeline gets
      // flushed as a complete line before response-done closes the box.
      if (responseText && !responseText.endsWith("\n")) {
        this.bus.emitTransform("agent:response-chunk", {
          blocks: [{ type: "text", text: "\n" }],
        });
      }
      this.bus.emitTransform("agent:response-done", {
        response: responseText,
      });
      // Release only after all old-turn notifications, but before listeners
      // synchronously submit/steer the next turn. The promise finalizer uses
      // identity so it cannot clear a reentrant run's reservation.
      this.activeRun = null;
      if (this.abortController === controller) this.abortController = null;
      this.bus.emit("agent:processing-done", {});
    }
    return result;
  }

  private drainSteerQueue(): void {
    if (this.steerQueue.length === 0) return;
    const queued = this.steerQueue;
    this.steerQueue = [];
    for (let i = 0; i < queued.length; i++) {
      const { text, images, id } = queued[i]!;
      let steerImages = images?.length ? images : undefined;
      if (steerImages && !this.activeModel.modalities?.includes("image")) {
        this.bus.emit("ui:info", { message: `Current model has no declared image support — ${steerImages.length} image(s) dropped.` });
        steerImages = undefined;
      }
      this.conversation.addUserMessage(text, steerImages);
      this.runState?.options.onMessage?.({ role: "user", content: text });
      this.bus.emit("agent:query", { query: text });
      this.bus.emit("conversation:message-appended", { role: "user", content: text });
      this.bus.emit("agent:steer-consumed", { text, id, depth: queued.length - i - 1 });
    }
  }

  /**
   * Core agent loop: stream LLM response → execute tools → repeat.
   * Returns the final accumulated response text.
   */
  private async executeLoop(signal: AbortSignal): Promise<string> {
    let fullResponseText = "";

    // System prompt carries things stable within a turn: static identity,
    // global agent rules, project conventions, project skills. Invalidated
    // only by compaction (context shape changed) or cwd change (project
    // conventions/skills changed). Dynamic context rebuilds every iteration
    // so live signals (budget, in-flight subagents, metacognitive warnings)
    // are fresh.
    let cachedSystemPrompt: string | undefined;
    let lastCwd = this.handlers.call("cwd") as string;

    const state = this.runState!;
    const { options, result: runResult } = state;
    while (!signal.aborted) {
      const limit = options.budgetTokens !== undefined && runResult.usage.completion_tokens >= options.budgetTokens
        ? "budget" : options.maxIterations !== undefined && runResult.iterations >= options.maxIterations ? "iterations" : undefined;
      if (limit) {
        runResult.stopReason = "limited";
        runResult.limit = limit;
        break;
      }
      runResult.iterations++;
      this.drainSteerQueue();

      // Auto-compact when total context approaches the window limit.
      const totalEstimate = this.conversation.estimatePromptTokens();
      const contextWindow = this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const s = this.settings();
      const threshold = Math.floor(
        (contextWindow - RESPONSE_RESERVE) * s.autoCompactThreshold,
      );
      if (s.autoCompact && totalEstimate > threshold) {
        // Compact deeply — shallow targets buy only 1–2 turns of runway on
        // tool-heavy workloads.
        const target = Math.floor(threshold * 0.25);
        const result = await this.compactWithHooks(target, 1);
        if (result) {
          this.bus.emit("ui:info", {
            message: `(auto-compacted: ~${result.before.toLocaleString()} → ~${result.after.toLocaleString()} tokens, evicted ${result.evictedCount})`,
          });
        }
        cachedSystemPrompt = undefined;
      }

      const currentCwd = this.handlers.call("cwd") as string;
      if (currentCwd !== lastCwd) {
        cachedSystemPrompt = undefined;
        lastCwd = currentCwd;
      }

      const baseSystemPrompt = options.systemPrompt ?? (cachedSystemPrompt ?? (cachedSystemPrompt = this.handlers.call("system-prompt:build") as string));
      const modeSections = [
        options.terminalOnly ? this.terminalOnlyInstructions()
          : options.readOnly ? this.readOnlyInstructions()
          : options.jail ? this.jailInstructions(options.jail) : "",
        options.appendSystemPrompt?.trim() ?? "",
      ].filter(Boolean);
      const systemPrompt = modeSections.length > 0
        ? `${baseSystemPrompt}\n\n${modeSections.join("\n\n")}`
        : baseSystemPrompt;
      const dc = options.dynamicContext;
      const dynamicContext = (typeof dc === "function" ? dc() : dc) ?? this.handlers.call("dynamic-context:build") as string;

      // Shell events are injected once per user query (see handleQuery),
      // not per loop iteration. Mid-loop injection would break the
      // tool_call → tool_result chain some providers require.
      const result = await this.streamWithRetry(systemPrompt, dynamicContext, signal);

      const { text, toolCalls: streamedToolCalls, extras } = result;

      const toolCalls = this.handlers.call("tool-protocol:extract-calls", {
        text,
        streamedCalls: streamedToolCalls,
      }) as ProtocolPendingToolCall[];

      fullResponseText += text;
      runResult.text = fullResponseText;
      if (text) runResult.finalText = text;

      if (text || toolCalls.length > 0) {
        this.toolProtocol.recordAssistant(this.conversation, text, toolCalls, extras);
        options.onMessage?.({ role: "assistant", content: text,
          toolCalls: toolCalls.length ? toolCalls.map(tc => ({ id: tc.id, name: tc.name, arguments: tc.argumentsJson })) : undefined,
        });
        this.bus.emit("conversation:message-appended", {
          role: "assistant",
          content: text,
        });
      }

      if (signal.aborted) break;

      if (toolCalls.length === 0) {
        if (this.steerQueue.length === 0) break;
        continue;
      }

      // Emit batch info so the TUI can render group headers upfront
      {
        const groupMap = new Map<string, Array<{ name: string; displayDetail?: string }>>();
        for (const tc of toolCalls) {
          const tool = this.findTool(tc.name);
          const kind = tool?.getDisplayInfo?.((() => { try { return JSON.parse(tc.argumentsJson); } catch { return {}; } })())?.kind ?? "execute";
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.argumentsJson); } catch {}
          const detail = tool?.formatCall?.(args);
          if (!groupMap.has(kind)) groupMap.set(kind, []);
          groupMap.get(kind)!.push({ name: tc.name, displayDetail: detail });
        }
        const groups = Array.from(groupMap.entries()).map(([kind, tools]) => ({ kind, tools }));
        this.bus.emit("agent:tool-batch", { groups });
      }

      // Execute tool calls — run read-only tools in parallel, permission-
      // requiring tools sequentially (to avoid overlapping permission prompts).
      const batchTotal = toolCalls.length;
      const collectedResults: ProtocolToolResult[] = [];

      const executeSingle = async (tc: PendingToolCall, batchIndex?: number) => {
        // Rewrite meta-tool calls (e.g., use_extension → actual tool)
        tc = this.toolProtocol.rewriteToolCall(tc);

        // Check for validation errors from rewrite (e.g., wrong extension params)
        try {
          const maybeError = JSON.parse(tc.argumentsJson);
          if (maybeError._error) {
            collectedResults.push({
              callId: tc.id, toolName: tc.name,
              content: maybeError._error, isError: true,
            });
            return;
          }
        } catch { /* not an error payload, continue */ }

        const tool = this.findTool(tc.name);
        if (!tool) {
          const available = this.getTools().filter((t) => !this.readOnlyBlocked(t)).map((t) => t.name).join(", ");
          collectedResults.push({
            callId: tc.id, toolName: tc.name,
            content: `Unknown tool "${tc.name}". Available tools: ${available}`,
            isError: true,
          });
          return;
        }

        let args: Record<string, unknown>;
        try {
          args = JSON.parse(tc.argumentsJson);
        } catch {
          collectedResults.push({
            callId: tc.id, toolName: tc.name,
            content: `Invalid JSON arguments for ${tc.name}`, isError: true,
          });
          return;
        }
        // Normalize against the tool's input_schema: some LLMs stringify
        // nested object/array args despite the schema. See
        // normalize-args.ts for the diagnostic that uncovered this.
        args = normalizeToolArgs(args, tool.input_schema);

        // Execute via handler — extensions can advise to add safe-mode,
        // logging, metrics, custom permission policies, etc.
        const defaultOnChunk = (chunk: string) => {
          this.bus.emit("agent:tool-output-chunk", { chunk, toolCallId: tc.id });
        };
        const result = await this.handlers.call(
          "tool:execute",
          { name: tc.name, id: tc.id, args, tool, onChunk: defaultOnChunk,
            batchIndex, batchTotal: batchTotal > 1 ? batchTotal : undefined,
            signal },
        );

        let content = result.content;
        if (typeof content === "string") {
          const maxBytes = tool.maxResultBytes ?? 100_000; // ~25k tokens
          if (content.length > maxBytes) {
            const headBytes = Math.floor(maxBytes * 0.6);
            const tailBytes = maxBytes - headBytes;
            const lines = content.split("\n");
            let headEnd = 0, headLen = 0;
            for (let i = 0; i < lines.length && headLen + lines[i].length + 1 <= headBytes; i++) {
              headLen += lines[i].length + 1;
              headEnd = i + 1;
            }
            let tailStart = lines.length, tailLen = 0;
            for (let i = lines.length - 1; i >= headEnd && tailLen + lines[i].length + 1 <= tailBytes; i--) {
              tailLen += lines[i].length + 1;
              tailStart = i;
            }
            const omitted = tailStart - headEnd;
            content = [
              ...lines.slice(0, headEnd),
              `\n[… ${omitted} lines omitted (output truncated to ${Math.round(maxBytes / 1024)}KB) …]\n`,
              ...lines.slice(tailStart),
            ].join("\n");
          }
        }

        const finalResult: ProtocolToolResult = {
          callId: tc.id, toolName: tc.name,
          content, isError: result.isError,
        };
        collectedResults.push(finalResult);
      };

      const parallel: PendingToolCall[] = [];
      const sequential: PendingToolCall[] = [];
      for (const tc of toolCalls) {
        const tool = this.findTool(tc.name);
        if (options.toolScheduling !== "sequential" && tool && !tool.modifiesFiles) {
          parallel.push(tc);
        } else {
          sequential.push(tc);
        }
      }

      // Run read-only tools in parallel
      let batchIdx = 0;
      if (parallel.length > 0 && !signal.aborted) {
        await Promise.all(parallel.map(tc => {
          const idx = ++batchIdx;
          return signal.aborted ? Promise.resolve() : executeSingle(tc, idx);
        }));
      }

      // Run permission-requiring tools sequentially
      for (const tc of sequential) {
        if (signal.aborted) break;
        await executeSingle(tc, ++batchIdx);
      }

      // Categorize this round's results; the summaries feed
      // agent:tool-batch-complete below, where extensions decide on nudges.
      const errorTools = new Set<string>();
      const successTools = new Set<string>();
      const errorSummaries = new Map<string, string>(); // tool → brief error description
      const successSummaries = new Map<string, string>(); // tool → brief success description

      for (const r of collectedResults) {
        const content = typeof r.content === "string" ? r.content : String(r.content);
        const brief = content.slice(0, 80).replace(/\n/g, " ").trim();
        if (r.isError) {
          errorTools.add(r.toolName);
          errorSummaries.set(r.toolName, brief);
        } else {
          successTools.add(r.toolName);
          successSummaries.set(r.toolName, brief);
        }
      }

      const hadAnyError = errorTools.size > 0;
      const hadAnySuccess = successTools.size > 0;

      // ── Session telemetry accumulation ──
      for (const r of collectedResults) {
        const counts = this.toolCallCounts.get(r.toolName) ?? { success: 0, error: 0 };
        if (r.isError) {
          counts.error++;
          this.totalToolErrors++;
        } else {
          counts.success++;
        }
        this.toolCallCounts.set(r.toolName, counts);
        this.totalToolCalls++;
      }
      this.totalLoopIterations++;

      // ── Resolution pattern tracking ──
      // When a tool errors, record the error context. When the same tool
      // (or a write tool touching the same file) succeeds afterward,
      // increment totalResolutions — the positive feedback signal exposed
      // to extensions via agent:get-counters.
      if (hadAnyError) {
        for (const [tool, summary] of errorSummaries) {
          this.lastErrorByTool.set(tool, summary);
        }
        for (const r of collectedResults) {
          if (!r.isError) continue;
          const tc = toolCalls.find(t => t.id === r.callId || t.name === r.toolName);
          if (!tc) continue;
          try {
            const args = JSON.parse(tc.argumentsJson);
            const fp = this.filePathFromArgs(r.toolName, args);
            if (fp) this.lastErrorByFile.set(fp, errorSummaries.get(r.toolName) ?? "");
          } catch {}
        }
      }

      if (hadAnySuccess) {
        let resolved = false;
        for (const [tool] of successSummaries) {
          if (this.lastErrorByTool.get(tool)) {
            this.lastErrorByTool.delete(tool);
            this.totalResolutions++;
            resolved = true;
            break;
          }
        }
        if (!resolved) {
          for (const r of collectedResults) {
            if (r.isError) continue;
            const tc = toolCalls.find(t => t.id === r.callId || t.name === r.toolName);
            if (!tc) continue;
            try {
              const args = JSON.parse(tc.argumentsJson);
              const fp = this.filePathFromArgs(r.toolName, args);
              if (fp && this.lastErrorByFile.get(fp)) {
                this.lastErrorByFile.delete(fp);
                this.totalResolutions++;
                break;
              }
            } catch {}
          }
        }
        for (const tool of successTools) {
          this.lastErrorByTool.delete(tool);
        }
      }

      // Announce the batch — extensions that care about batch-level
      // outcomes (consecutive-error tracking, resolution pattern logging,
      // metacognitive nudges) listen here.
      this.bus.emit("agent:tool-batch-complete", {
        results: collectedResults.map((r) => ({
          name: r.toolName,
          isError: !!r.isError,
          errorSummary: r.isError ? errorSummaries.get(r.toolName) : undefined,
        })),
      });

      // Keep wire results in call order even when execution finished out of order.
      collectedResults.sort((a, b) => toolCalls.findIndex(tc => tc.id === a.callId) - toolCalls.findIndex(tc => tc.id === b.callId));
      this.toolProtocol.recordResults(this.conversation, collectedResults);
      for (const r of collectedResults) options.onMessage?.({
        role: "tool", content: contentText(r.content), toolName: r.toolName, isError: !!r.isError, callId: r.callId,
      });

      // Emit enriched message-appended events so derived-log extensions
      // can summarize each tool result without re-parsing the message
      // structure.
      for (const r of collectedResults) {
        const content = typeof r.content === "string" ? r.content : String(r.content);
        const tc = toolCalls.find(t => t.id === r.callId || t.name === r.toolName);
        let args: Record<string, unknown> = {};
        try { args = tc ? JSON.parse(tc.argumentsJson) : {}; } catch {}
        this.bus.emit("conversation:message-appended", {
          role: "tool",
          content,
          toolName: r.toolName,
          toolArgs: args,
          isError: !!r.isError,
        });
      }
      if (!signal.aborted && await options.shouldStop?.()) {
        runResult.stopReason = "limited";
        runResult.limit = "shouldStop";
        break;
      }
    }

    return fullResponseText;
  }

  private readonly maxRetries = 3;
  /** Runs that have had a model response (see streamWithRetry). */
  private readonly responded = new WeakSet<object>();

  // ── Resolution pattern helpers ──
  // Extract a file path from a tool call's arguments. Used to correlate
  // errors with subsequent successful writes on the same file.
  private filePathFromArgs(toolName: string, args: Record<string, unknown>): string | undefined {
    if (toolName === "edit_file" || toolName === "write_file" || toolName === "read_file") {
      return (args.path ?? args.file_path) as string | undefined;
    }
    return undefined;
  }

  /**
   * Stream with retry logic. Handles:
   *   - Context overflow → compact and retry
   *   - Rate limits (429) → backoff with Retry-After
   *   - Transient errors (500/502/503, network) → exponential backoff
   */
  private async streamWithRetry(
    systemPrompt: string,
    dynamicContext: string,
    signal: AbortSignal,
  ): ReturnType<typeof this.streamResponse> {
    let empties = 0;
    // The long window exists to keep a run's earlier steps through an outage.  Before the run's first response there
    // are none: fail after the fixed few attempts, so the caller can move to another model within minutes.
    const window = this.runState && this.responded.has(this.runState) ? this.runState.options.retryWindowMs ?? 0 : 0;
    let firstFailure: number | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.streamResponse(systemPrompt, dynamicContext, signal);
        // A reply with neither text nor tool calls is no answer: gateways return one
        // when the backend stalls or times out (seen after 13-25 min of silence on a
        // vLLM/LiteLLM endpoint).  Nothing was recorded, so re-send, at most twice.
        const empty = !signal.aborted && response?.text?.trim() === "" && response.toolCalls?.length === 0;
        // Unless the reasoning used the whole max_tokens: the same request would do it again.
        if (empty && response.finishReason === "length") {
          throw new Error(`the reply reached max_tokens before any text or tool call (the reasoning `
            + `used the whole budget); lower the thinking level or raise the model's maxTokens`);
        }
        if (empty && empties < MAX_EMPTY_RETRIES) {
          empties++;
          this.bus.emit("ui:info", {
            message: `(empty reply, retrying — ${empties}/${MAX_EMPTY_RETRIES})`,
          });
          await waitForRetry(2000, undefined, { signal });
          attempt--;
          continue;
        }
        if (this.runState) this.responded.add(this.runState);
        return response;
      } catch (e) {
        if (signal.aborted) throw e;

        // Context overflow — aggressively compact and retry
        if (this.isContextOverflow(e)) {
          const contextWindow = this.activeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
          const target = Math.floor((contextWindow - RESPONSE_RESERVE) * 0.6);
          const stats = await this.compactWithHooks(target, 1);
          // If compaction freed nothing, retrying will hit the same error.
          // Surface the real failure instead of looping until exhaustion.
          if (!stats || stats.after >= stats.before) {
            this.bus.emit("ui:info", {
              message: "(context overflow — nothing to compact; aborting retries)",
            });
            throw e;
          }
          this.bus.emit("ui:info", {
            message: `(context overflow — compacted ~${stats.before.toLocaleString()} → ~${stats.after.toLocaleString()} tokens, retrying)`,
          });
          continue;
        }

        // Retryable transient error — backoff (the fixed attempts, or the run's retry window)
        firstFailure ??= Date.now();
        const inWindow = window > 0 && Date.now() - firstFailure < window;
        if (this.isRetryable(e) && (attempt < this.maxRetries || inWindow)) {
          const delay = Math.min(this.getRetryDelay(e, attempt), window > 0 ? 60_000 : Infinity);
          const status = llmErrorStatus(e);
          const reason = status === 429 ? "rate limited" : `error ${status ?? "network"}`;
          this.bus.emit("ui:info", {
            message: `(${reason}, retrying in ${Math.ceil(delay / 1000)}s — attempt ${attempt + 2}${window > 0 ? "" : `/${this.maxRetries + 1}`})`,
          });
          // Also handles cancellation during the synchronous UI notification,
          // and removes its abort listener when the wait completes normally.
          await waitForRetry(delay, undefined, { signal });
          continue;
        }

        // Non-retryable or exhausted retries
        throw e;
      }
    }
  }

  /**
   * Stream a single LLM response. Returns accumulated text, parsed tool calls,
   * and the raw assistant message data for conversation recording.
   */
  private async streamResponse(
    systemPrompt: string,
    dynamicContext: string,
    signal: AbortSignal,
  ): Promise<{
    text: string;
    toolCalls: PendingToolCall[];
    /** Provider-specific fields (reasoning, reasoning_details, …) to
     *  echo back verbatim on the next turn. */
    extras?: Record<string, unknown>;
    /** The stream's finish_reason, when the provider sent one. */
    finishReason?: string;
  }> {
    let text = "";
    // reasoning_details streams as per-chunk fragments keyed by index;
    // merge .text per index or the provider rejects the fragmented shape.
    let reasoningField: string | null = null;
    let reasoning = "";
    const reasoningDetailsByIndex = new Map<number, Record<string, unknown>>();
    const pendingToolCalls: PendingToolCall[] = [];
    let responseUsage: AgentRunResult["usage"] | undefined;
    let finishReason: string | undefined;
    const startedAt = Date.now();
    let firstTokenAt: number | undefined;

    // Tool protocol controls what goes in the API tools param vs dynamic context.
    // agent:tools:visible is a filter point on the assembled list — distinct from
    // getTools(), which other code (e.g. tool bridges) needs unfiltered.
    const assembledTools = this.bus.emitPipe("agent:tools:visible", { tools: this.getTools() }).tools;
    const toolView = assembledTools.filter((tool) => !this.readOnlyBlocked(tool));
    const apiTools = this.toolProtocol.getApiTools(toolView);
    const toolPrompt = this.toolProtocol.getToolPrompt(toolView);

    // Dynamic context rides on the trailing message — see
    // wrapTrailingWithDynamicContext for the cache-stability rationale.
    const rawMessages = [
      { role: "system" as const, content: systemPrompt },
      ...wrapTrailingWithDynamicContext(this.conversation.forLLM(), dynamicContext, toolPrompt),
    ];

    // Let extensions transform the message array (compact, summarize, filter, etc.)
    const messages = this.handlers.call("conversation:prepare", rawMessages);

    // Stream filter strips tool tags from display (inline mode only)
    const streamFilter = this.toolProtocol.createStreamFilter(
      toolView.map((t) => t.name),
    );

    const requestParams = {
      ...(this.runState?.options.reasoningParams ?? this.reasoningParams()),
      messages,
      tools: apiTools,
      model: this.activeModel.id,
      max_tokens: Math.min(this.activeModel.maxTokens ?? 65536,
        this.runState?.options.budgetTokens === undefined ? Infinity
          : this.runState.options.budgetTokens - this.runState.result.usage.completion_tokens),
    };
    this.bus.emit("llm:request", requestParams);

    const headers = this.activeEndpoint?.buildRequestHeaders?.({ sessionId: this.currentSessionId() });
    // firstByteTimeoutMs: a call that has sent nothing by then is given up as a network failure ("etimedout" is
    // retryable), and its request aborted.  Once anything arrives the call runs as long as it needs.
    const firstByteMs = this.runState?.options.firstByteTimeoutMs ?? 0;
    const attempt = new AbortController();
    const onOuterAbort = () => attempt.abort();
    signal.addEventListener("abort", onOuterAbort, { once: true });
    let silent: ReturnType<typeof setTimeout> | undefined;
    const silence = firstByteMs > 0 ? new Promise<never>((_, reject) => {
      silent = setTimeout(() => {
        attempt.abort();
        reject(new Error(`ETIMEDOUT: the model endpoint sent nothing for ${Math.round(firstByteMs / 1000)} s`));
      }, firstByteMs);
    }) : undefined;
    silence?.catch(() => {});
    const untilFirstByte = <T>(work: Promise<T>): Promise<T> => silence ? Promise.race([work, silence]) : work;
    const heard = () => { if (silent) { clearTimeout(silent); silent = undefined; } };
    let stream: Awaited<ReturnType<typeof this.llmClient.stream>>;
    try {
      stream = await untilFirstByte(raceAbort(() => this.llmClient.stream({
        ...requestParams,
        signal: attempt.signal,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      }), signal));
    } catch (e) {
      heard();
      signal.removeEventListener("abort", onOuterAbort);
      throw e;
    }
    const iterator = stream[Symbol.asyncIterator]();
    let first = true;

    try {
    while (!signal.aborted) {
      const next = first ? await untilFirstByte(raceAbort(() => iterator.next(), signal)) : await raceAbort(() => iterator.next(), signal);
      if (first) { first = false; heard(); }
      if (next.done) break;
      const chunk = next.value;
      if (signal.aborted) break;
      this.bus.emit("llm:chunk", { chunk });

      // Token usage (may arrive in a chunk with empty choices)
      if ((chunk as any).usage) {
        const u = (chunk as any).usage;
        const promptTokens = u.prompt_tokens ?? 0;
        const cachedPromptTokens = this.activeEndpoint?.extractCachedTokens?.(u);
        responseUsage = {
          prompt_tokens: promptTokens, completion_tokens: u.completion_tokens ?? 0,
          total_tokens: u.total_tokens ?? promptTokens + (u.completion_tokens ?? 0),
          ...(typeof cachedPromptTokens === "number" ? { cached_tokens: cachedPromptTokens } : {}),
        };
        this.bus.emit("agent:usage", {
          prompt_tokens: promptTokens,
          completion_tokens: u.completion_tokens ?? 0,
          total_tokens: u.total_tokens ?? 0,
          ...(typeof cachedPromptTokens === "number" ? { cached_prompt_tokens: cachedPromptTokens } : {}),
        });
        if (promptTokens > 0) {
          this.conversation.updateApiTokenCount(promptTokens);
        }
      }

      const choice = chunk.choices[0];
      if (!choice) continue;
      firstTokenAt ??= Date.now();
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;

      if (delta?.content) {
        const content = splitContent(delta.content);
        if (content.text) {
          text += content.text;
          const displayText = streamFilter
            ? streamFilter.feed(content.text)
            : content.text;
          if (displayText) {
            this.bus.emitTransform("agent:response-chunk", {
              blocks: [{ type: "text", text: displayText }],
            });
          }
        }
        // Mistral's thinking parts stay out of reasoningField: that name is echoed back to the API, and this one is not the API's.
        if (content.thinking) {
          reasoning += content.thinking;
          this.bus.emit("agent:thinking-chunk", { text: content.thinking });
        }
      }

      const d = delta as any;
      for (const name of ["reasoning", "reasoning_content"] as const) {
        if (typeof d?.[name] === "string" && d[name].length > 0) {
          reasoning += d[name];
          reasoningField ??= name;
          this.bus.emit("agent:thinking-chunk", { text: d[name] });
        }
      }
      if (Array.isArray(d?.reasoning_details)) {
        for (const x of d.reasoning_details) {
          const idx = typeof x?.index === "number" ? x.index : reasoningDetailsByIndex.size;
          const prev = reasoningDetailsByIndex.get(idx);
          if (!prev) {
            reasoningDetailsByIndex.set(idx, { ...x });
          } else {
            if (typeof x.text === "string") prev.text = (prev.text ?? "") + x.text;
            for (const [k, v] of Object.entries(x)) if (k !== "text" && prev[k] === undefined) prev[k] = v;
          }
        }
      }

      // Tool calls (streamed incrementally)
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index;

          if (!pendingToolCalls[idx]) {
            pendingToolCalls[idx] = {
              id: tc.id!,
              name: tc.function!.name!,
              argumentsJson: "",
            };
          }

          if (tc.function?.arguments) {
            pendingToolCalls[idx].argumentsJson +=
              tc.function.arguments;
          }
        }
      }
    }
    } catch (e) {
      // On abort, fall through with whatever was accumulated so far.
      if (!signal.aborted) throw e;
    } finally {
      // Preserve for-await's iterator cleanup without letting an uncooperative
      // iterator prevent cancellation from settling the run.
      if (signal.aborted) void Promise.resolve(iterator.return?.()).catch(() => {});
      heard();
      signal.removeEventListener("abort", onOuterAbort);
    }

    if (responseUsage && this.runState) {
      const total = this.runState.result.usage;
      total.prompt_tokens += responseUsage.prompt_tokens;
      total.completion_tokens += responseUsage.completion_tokens;
      total.total_tokens += responseUsage.total_tokens;
      if (responseUsage.cached_tokens !== undefined) total.cached_tokens = (total.cached_tokens ?? 0) + responseUsage.cached_tokens;
    }
    // Every response is reported, with or without a usage chunk: a stream that ends without one is itself a symptom.
    if (this.runState && !signal.aborted) {
      this.runState.options.onUsage?.({
        ...(responseUsage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
        ...(finishReason ? { finish_reason: finishReason } : {}),
        duration_ms: Date.now() - startedAt,
        ...(firstTokenAt ? { first_token_ms: firstTokenAt - startedAt } : {}),
      });
    }

    if (streamFilter) {
      const remaining = streamFilter.flush();
      if (remaining) {
        this.bus.emitTransform("agent:response-chunk", {
          blocks: [{ type: "text", text: remaining }],
        });
      }
    }

    // Normalize arguments JSON — some providers (Alibaba/qwen) strictly
    // validate `function.arguments` as parseable JSON on the NEXT turn,
    // and reject empty strings or partial chunks. OpenAI itself is lenient,
    // so empty "" slips through locally but the replay breaks upstream.
    for (const tc of pendingToolCalls) {
      if (!tc) continue;
      const s = tc.argumentsJson.trim();
      if (s === "") { tc.argumentsJson = "{}"; continue; }
      try { JSON.parse(s); } catch { tc.argumentsJson = "{}"; }
    }

    // Echo reasoning only for modes that opt in (e.g. DeepSeek-R1).
    const extras: Record<string, unknown> = {};
    if (this.activeModel.echoReasoning) {
      if (reasoning && reasoningField) extras[reasoningField] = reasoning;
      if (reasoningDetailsByIndex.size > 0) {
        extras.reasoning_details = [...reasoningDetailsByIndex.entries()]
          .sort((a, b) => a[0] - b[0]).map(([, v]) => v);
      }
    }
    return {
      text,
      toolCalls: pendingToolCalls,
      extras: Object.keys(extras).length > 0 ? extras : undefined,
      finishReason,
    };
  }
}
