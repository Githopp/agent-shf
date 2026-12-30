/** Agent-protocol events. Speak this to be a backend; consume it to be a frontend. */
import type { ContentBlock, EventBus } from "../core/event-bus.js";
import type { ConversationInfo } from "./conversation-store.js";
import type { Model, ProviderRegistration } from "./host-types.js";
import type { QuestInfo } from "./quests.js";
import type { ImageContent, ToolDefinition, ToolResultDisplay } from "./types.js";

export interface AgentIdentity {
  name: string;
  version: string;
  model?: string;
  provider?: string;
  /** Human-readable model name reported by the backend. */
  label?: string;
  contextWindow?: number;
}

declare module "../core/event-bus.js" {
  interface BusEvents {
    /** Sync pipe: extensions append core tool names; unioned with settings.coreTools. */
    "agent:core-tools:collect": { names: string[] };

    "agent:providers": { providers: ProviderRegistration[] };
    "agent:providers:changed": Record<string, never>;
    "provider:configure": {
      id: string;
      reasoningParams?: (level: string, model?: string) => Record<string, unknown>;
      cacheTokens?: (usage: Record<string, unknown>) => number | undefined;
      requestHeaders?: (info: { sessionId?: string }) => Record<string, string>;
    };

    "agent:models-changed": Record<string, never>;
    "config:switch-provider": { provider: string };

    "agent:info": AgentIdentity;
    "agent:tools": { tools: ToolDefinition[] };
    /** Filter point: the assembled tool list as the model will see it, after getTools(). */
    "agent:tools:visible": { tools: ToolDefinition[] };
    "agent:instructions": { instructions: Array<{ name: string; text: string }> };
    "agent:skills": { skills: Array<{ name: string; description: string; filePath: string }> };

    /** readOnly / terminalOnly / jail / systemPrompt / agent come from agent
     *  modes; a backend declares which it enforces in its registration's
     *  `capabilities`. */
    "agent:submit": {
      query: string;
      images?: ImageContent[];
      readOnly?: boolean;
      terminalOnly?: boolean;
      /** Change files only in the project around the shell's cwd (backends with
       *  capabilities.jail); options say what else the jail reaches (web, kvm, nix, rw, ro,
       *  egress). Backends other than ash run whole in it (see jail-harness.ts).
       *  With readOnly it is not a request to jail: it gives the options of the
       *  jail a backend holds read-only with, if it does (pi and ACP agents
       *  run whole in one, the project read-only). */
      jail?: boolean | import("./jail.js").JailOptions;
      systemPrompt?: { text: string; mode: "append" | "replace" };
      /** Thinking level for this run only; the preference is untouched and
       *  applies again to the next run. An unknown level is ignored. */
      thinking?: string;
      /** The Claude Code agent this query runs as (an agent mode's `agent`);
       *  only for backends with the `agent` capability. */
      agent?: string;
      /** The agent mode's key (e.g. ">" or "#") the query was typed in.
       *  Remembered as the key of the conversation's first query: the saved
       *  conversation keeps it, and agent:get-conversations filters by it. */
      key?: string;
      /** Whether this key's answer may be handed to other conversations. */
      share?: boolean;
      /** False for a folder agent: neither shell nor other-agent history is
       *  injected, and the turns that were eligible count as sent. */
      history?: boolean;
      /** Ask this ash model the same question side by side (the `>>` prompt):
       *  a second agent, read-only, on its own child host and with its own
       *  conversation. It starts from this conversation as it is before the
       *  question and keeps its own from then on, until agent:compare-end, a
       *  question without `compare`, or anything that replaces or cuts this
       *  conversation. ash only; other backends ignore it. */
      compare?: { id: string; provider: string };
    };
    /** The second agent of a question with `compare` starts to answer: `bus` is
     *  its child host's own bus (the same one while it is the same agent).
     *  Emitted before anything of its answer is on that bus. */
    "agent:compare-started": { bus: EventBus; id: string; provider: string };
    /** The second agent is done: exactly once for each agent:submit with
     *  `compare`, whatever happened — also when it could not start (then
     *  without agent:compare-started) or the question was refused. `error` is
     *  set when it failed or was cancelled. May come before or after the first
     *  agent's agent:processing-done. */
    "agent:compare-done": { error?: string };
    /** Forget the second agent and its conversation; a running answer of it is
     *  cancelled. The first agent's conversation is untouched. */
    "agent:compare-end": Record<string, never>;
    "agent:cancel-request": { silent?: boolean };
    /** Pipe: the prompts of the active backend's conversation, oldest first,
     *  that it can go back to (Esc on an empty agent prompt lists them).
     *  `agent` is the asking mode's agent, so a backend that keeps one
     *  conversation per agent answers from the right one (ash ignores it). */
    "agent:get-prompts": { agent?: string; prompts: Array<{ id: string; text: string }> };
    /** Take the conversation back to just before prompt `id` (from
     *  agent:get-prompts): it and everything after it are forgotten, and so
     *  are the sidequests that branched off the forgotten part. `agent` is
     *  the asking mode's agent, as in agent:get-prompts. */
    "agent:rewind": { id: string; agent?: string };
    /** Pipe: the quest tree — main and its sidequests, oldest first — answered
     *  by ash only, while it is busy too. `prompts` are the quest's own prompts
     *  after its fork point (all of them for main). A backend that does not
     *  answer keeps the caller's flat list. */
    "agent:get-quests": { quests: QuestInfo[] };
    /** Start a sidequest of the quest holding prompt `fromPromptId`, after that
     *  prompt's answer; it becomes the active quest. Refused while ash is busy. */
    "agent:quest-start": { fromPromptId: string };
    /** Make quest `id` the active quest. With `summary` — only when `id` is an
     *  ancestor of the active quest, otherwise the flag is ignored — the active
     *  quest's model first writes a short summary of the side (no tools), kept
     *  as the target's pending summary. Refused while ash is busy. */
    "agent:quest-switch": { id: string; summary?: boolean };
    /** Emitted after ash wrote a summary on a switch: `questId` is the side it
     *  sums up, `targetId` the quest keeping it as pending summary. */
    "agent:quest-summary": { questId: string; targetId: string; text: string };
    /** Emitted after every quest start or switch: `id` is the now-active quest. */
    "agent:quest-switched": { id: string };
    /** Start a parallel sidequest of the active quest, on its own child host,
     *  read-only — allowed while ash is busy answering main (that is the
     *  point). It is a quest in the tree: parent is the active quest, fork
     *  point the active quest's last finished prompt (a running turn is not
     *  part of it; when nothing has finished yet the side starts empty).
     *  Then `text` is asked in it. `requestId` is an optional correlation id
     *  the starter picks: ash echoes it in agent:side-started and
     *  agent:side-start-failed, so the starter binds the side to the start
     *  that asked for it — two starts with the same question stay distinct. */
    "agent:side-start": { text: string; requestId?: string };
    /** Emitted right after a side's child host is created: `id` is its quest
     *  in the tree, `bus` the child host's own bus — a panel attaches its
     *  renderer to that bus. `text` is the question the side was started
     *  with, asked in it right after this event — not yet in the quest's
     *  prompts when this fires, so a panel takes the question from here, not
     *  from agent:get-quests. `requestId` echoes the start's when it had one. */
    "agent:side-started": { id: string; bus: EventBus; text: string; requestId?: string };
    /** Emitted when a side cannot start — its child host fails to create:
     *  `error` says why. `requestId` echoes the agent:side-start that had
     *  one; the panel waiting on that request shows the error and stops
     *  waiting. When the start had no requestId no panel can claim the
     *  failure, and ash emits ui:error as before. */
    "agent:side-start-failed": { requestId?: string; error: string };
    /** A follow-up question in a side, continuing its history. Refused with
     *  ui:error while that side's answer is still running. */
    "agent:side-ask": { id: string; text: string };
    /** Cancel a side's running answer. */
    "agent:side-cancel": { id: string };
    /** Emitted when a side's answer ends — finished, failed or cancelled.
     *  `error` is set when the answer failed or was cancelled. */
    "agent:side-done": { id: string; error?: string };
    /** Pipe: the saved conversations of `folder` (default: the loop's cwd),
     *  newest updatedAt first, at most 30 — answered by ash only. With `key`,
     *  only the conversations that key's first query started. The conversation
     *  open in the loop is left out. */
    "agent:get-conversations": { folder?: string; key?: string; conversations: ConversationInfo[] };
    /** Resume a saved conversation (`id` from agent:get-conversations): the
     *  current conversation is saved first and its running sides cancelled
     *  and retired, then the saved tree is loaded and its active quest shown.
     *  Refused with ui:error while ash is busy; a file that cannot be loaded
     *  changes nothing. */
    "agent:resume-conversation": { id: string };
    /** Emitted after a resume: `firstPrompt`, `prompts` (over all quests) and
     *  `sidequests` are the saved file's; `lastPrompt` and `lastAnswer` are
     *  the active quest's last prompt text and its final answer's text, when
     *  it has them — where the shell can show you stand. */
    "agent:conversation-resumed": {
      id: string;
      firstPrompt: string;
      prompts: number;
      sidequests: number;
      lastPrompt?: string;
      lastAnswer?: string;
    };
    "agent:append-user-message": { text: string };
    // Optional id: re-steer with a pending id edits it; cancel by id removes it.
    "agent:steer": { text: string; images?: ImageContent[]; id?: string };
    "agent:steer-cancel": { id?: string };
    "agent:steer-queued": { text: string; id?: string; depth: number };
    "agent:steer-consumed": { text: string; id?: string; depth: number };
    "agent:steer-dropped": { texts: string[]; ids?: Array<string | undefined>; reason: "cancelled" | "aborted" };
    "agent:query": { query: string };
    "agent:reset-session": { reason?: "new" | "switch" | "folder"; agent?: string };
    "agent:compact-request": Record<string, never>;

    "agent:thinking-chunk": { text: string };
    "agent:response-chunk": { blocks: ContentBlock[] };
    "agent:response-done": { response: string };
    "agent:usage": { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_prompt_tokens?: number };

    "agent:processing-start": Record<string, never>;
    "agent:processing-done": Record<string, never>;
    /** Pipe: extensions add work still in flight between turns (e.g. background subagents); `-p` waits for 0. */
    "agent:pending-work": { count: number };
    /** Emit when that count may have changed. */
    "agent:pending-work-changed": Record<string, never>;
    "agent:cancelled": Record<string, never>;
    "agent:error": { message: string };

    "agent:tool-call": { tool: string; args: Record<string, unknown> };
    "agent:tool-output": {
      tool: string;
      output: string;
      exitCode: number | null;
    };
    "agent:tool-batch": {
      groups: Array<{
        kind: string;
        tools: Array<{ name: string; displayDetail?: string }>;
      }>;
    };
    "agent:tool-batch-complete": {
      results: Array<{ name: string; isError: boolean; errorSummary?: string }>;
    };
    "agent:tool-started": {
      title: string;
      /** Canonical tool name; `title` is the display label and may differ. */
      name?: string;
      toolCallId?: string;
      kind?: string;
      icon?: string;
      locations?: { path: string; line?: number | null }[];
      rawInput?: unknown;
      displayDetail?: string;
      /** highlight.js identifier for rawInput.source. */
      sourceLanguage?: string;
      batchIndex?: number;
      batchTotal?: number;
    };
    "agent:tool-completed": {
      toolCallId?: string;
      exitCode: number | null;
      rawOutput?: unknown;
      kind?: string;
      resultDisplay?: ToolResultDisplay;
    };
    "agent:tool-output-chunk": { chunk: string; toolCallId?: string };

    "tool:interactive-start": Record<string, never>;
    "tool:interactive-end": Record<string, never>;

    "agent:subagent-started": { taskId: string; task: string };
    "agent:subagent-completed": { taskId: string; task: string; result: string; isError: boolean };

    "agent:terminal-intercept": {
      command: string;
      cwd: string;
      intercepted: boolean;
      output: string;
    };

    "conversation:message-appended": {
      role: "user" | "assistant" | "tool" | "system";
      content: string;
      toolName?: string;
      toolArgs?: Record<string, unknown>;
      isError?: boolean;
    };
    "conversation:after-compact": {
      beforeTokens: number;
      afterTokens: number;
      evictedCount: number;
    };

    "context:get-stats": {
      activeTokens: number;
      totalTokens: number;
      budgetTokens: number;
    };
    "context:snapshot": {
      messages: unknown[];
      contextWindow: number;
      activeTokens: number;
      skipTokens?: boolean;
    };
    "context:compact": {
      strategy?:
        | { kind: "two-tier-pin"; target: number; keepRecent?: number; force?: boolean }
        | { kind: "rewind"; toIndex: number }
        | { kind: "replace"; messages: unknown[] };
      stats?: { before: number; after: number; evictedCount: number };
    };

    "config:switch-model": { id: string; provider: string; persist?: boolean };
    "config:get-models": { models: Model[]; active: Model | null };
    /** Set the thinking level; `persist: false` keeps it for the session
     *  only (agent modes pick one for their own queries). */
    "config:set-thinking": { level: string; persist?: boolean };
    "config:get-thinking": { level: string; levels: string[]; supported: boolean; perQuery?: boolean };

    "llm:request": {
      messages: unknown[];
      tools?: unknown;
      model?: string;
      max_tokens?: number;
      reasoning_effort?: string;
    };
    "llm:chunk": { chunk: unknown };
  }
}

export {};
