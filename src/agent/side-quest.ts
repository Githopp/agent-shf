/** A panel side's child agent host: its own bus, conversation and abort
 *  controller, built the way runSubagent builds one (createAgentHost +
 *  ashEngine). The agent loop imports this dynamically, on first use — the
 *  runtime imports the loop, so a static import here would be a cycle. */
import type { EventBus } from "../core/event-bus.js";
import type { Settings } from "../core/settings.js";
import type { AgentShMessage, LlmClient, LlmClientConfig } from "./llm-client.js";
import type { Model, ModelEndpoint } from "./host-types.js";
import type { JailRun } from "./jail.js";
import type { ToolDefinition } from "./types.js";
import { createAgentHost, ashEngine } from "../runtime/index.js";

export interface SideHostOptions {
  cwd: string;
  /** Main's client; forked when it can be, so the child never reconfigures
   *  main's. */
  llmClient: LlmClient;
  /** The model main's queries use. */
  model: Model;
  endpoint: ModelEndpoint | undefined;
  /** The side's tools, already filtered read-only by the caller. */
  tools: ToolDefinition[];
  toolMode: NonNullable<Settings["toolMode"]>;
  /** Extra overrides for the forked client — a compare agent on another
   *  provider's endpoint needs that endpoint's key and base URL and the
   *  provider's requestBody, not main's. Main's client is never reconfigured. */
  forkOverrides?: Partial<LlmClientConfig>;
  /** Main's compaction settings, for a host whose conversation can get as long
   *  as main's (a compare agent). Without them nothing is compacted. */
  compaction?: Pick<Settings, "autoCompact" | "autoCompactThreshold">;
}

/** What one answer in a side runs with. */
export interface SideAnswerOptions {
  /** The side's stored messages; the answer continues them. */
  history: AgentShMessage[];
  /** The system prompt main uses. */
  systemPrompt: string;
  appendSystemPrompt?: string;
  readOnly?: boolean;
  terminalOnly?: boolean;
  jail?: JailRun;
  reasoningParams?: Record<string, unknown>;
  signal: AbortSignal;
}

export interface SideHost {
  /** The child host's own bus — a panel attaches its renderer to it. */
  readonly bus: EventBus;
  /** Ask the side's question; resolves when the answer ends. `error` is set
   *  when the answer failed or was cancelled. */
  answer(text: string, options: SideAnswerOptions): Promise<{ error?: string }>;
  /** The conversation as the next request would send it — dangling tool
   *  calls stubbed, orphan results dropped — each message's meta kept. Stored
   *  in the side's quest after every answer. */
  messages(): AgentShMessage[];
  dispose(): Promise<void>;
}

export async function createSideHost(options: SideHostOptions): Promise<SideHost> {
  // Real clients own their configuration; lightweight test clients need not fork.
  const client = typeof options.llmClient.fork === "function"
    ? options.llmClient.fork({ ...options.forkOverrides, model: options.model.id })
    : options.llmClient;
  const host = await createAgentHost({
    cwd: options.cwd,
    settings: { autoCompact: false, ...options.compaction, toolMode: options.toolMode },
    extensions: [ashEngine({
      client,
      model: options.model,
      endpoint: options.endpoint,
      tools: options.tools,
    })],
  });
  return {
    bus: host.context.bus,
    async answer(text, opts) {
      const result = await host.run(text, {
        history: structuredClone(opts.history),
        systemPrompt: opts.systemPrompt,
        ...(opts.appendSystemPrompt ? { appendSystemPrompt: opts.appendSystemPrompt } : {}),
        ...(opts.readOnly ? { readOnly: true } : {}),
        ...(opts.terminalOnly ? { terminalOnly: true } : {}),
        ...(opts.jail ? { jail: opts.jail } : {}),
        ...(opts.reasoningParams ? { reasoningParams: opts.reasoningParams } : {}),
        signal: opts.signal,
      });
      if (result.status === "failed") {
        return { error: result.error ?? result.details?.error ?? "The side's answer failed." };
      }
      if (result.status === "cancelled") return { error: "cancelled" };
      return {};
    },
    messages() {
      return structuredClone(host.context.call("conversation:get-send-messages") as AgentShMessage[]);
    },
    dispose() {
      return host.dispose();
    },
  };
}
