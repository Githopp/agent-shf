/** The second agent of a `>>` compare question. It answers the same question
 *  as the first agent, side by side, on its own child host and with its own
 *  conversation — never a quest: it stays out of the quest tree, the saved
 *  conversation and the prompts list.
 *
 *  The agent loop owns the first agent and hands each compare question over
 *  once its context is built (answer()); this file owns everything of the
 *  second agent — host, model, messages, cancellation — and the
 *  agent:compare-started / agent:compare-done events. Anything that replaces
 *  or cuts the first agent's conversation drops the second agent (drop());
 *  the next compare question starts a new one from the conversation as it is
 *  then. A failure here never reaches the first agent's bus: it surfaces in
 *  the ticket's agent:compare-done.
 */
import type { EventBus } from "../core/event-bus.js";
import type { Settings } from "../core/settings.js";
import type { AgentShMessage, LlmClient, LlmClientConfig } from "./llm-client.js";
import type { Model, ModelEndpoint } from "./host-types.js";
import type { JailRun } from "./jail.js";
import type { SideHost, SideHostOptions } from "./side-quest.js";
import type { ToolDefinition } from "./types.js";

/** The compare target of an agent:submit (`compare: { id, provider }`). */
export interface CompareTarget {
  id: string;
  provider: string;
}

/** What the first agent hands over with a compare question, built once its
 *  context exists. Detached data only — the second agent reads nothing of the
 *  first agent's run state after the handover. */
export interface CompareQuestion {
  /** The first agent's conversation as it was before this question. */
  history: AgentShMessage[];
  /** The user message text exactly as the first agent received it — query
   *  context and pending sidequest summary included. Built once, by the first
   *  agent: query-context:build has side effects and must not run again. */
  text: string;
  /** The base system prompt of the first agent's run (a replaced one). */
  systemPrompt: string;
  /** The text the first agent's run appended to its system prompt. */
  appendSystemPrompt?: string;
}

/** What the second agent needs from the first agent's loop. Everything
 *  run-dependent is read synchronously at the handover, while the run state
 *  is still this run's. */
export interface CompareServices {
  /** The first agent's bus — compare-started and compare-done go out on it. */
  bus: EventBus;
  /** The first agent's client; forked for the child, never reconfigured. */
  llmClient: LlmClient;
  /** The working folder, as the first agent's run has it. */
  cwd(): string;
  /** The tool mode for the child host. */
  toolMode(): NonNullable<Settings["toolMode"]>;
  /** The first agent's compaction settings: the second one's conversation gets
   *  as long as the first one's. */
  compaction(): Pick<Settings, "autoCompact" | "autoCompactThreshold">;
  /** The selectable models, looked up the way config:switch-model does. */
  models(): Model[];
  /** The endpoint of a model, resolved the way config:switch-model does. */
  endpoint(model: Model): ModelEndpoint | undefined;
  /** The provider's requestBody from the settings. */
  requestBody(provider: string): Record<string, unknown> | undefined;
  /** Thinking params for a model on its endpoint at a preferred level. */
  reasoningParams(model: Model, endpoint: ModelEndpoint | undefined, preferred: string): Record<string, unknown>;
  /** The thinking level the first run uses: its own, else the preference. */
  thinkingLevel(): string;
  /** The tools and access a read-only side of the current run gets. */
  sideAccess(): { tools: ToolDefinition[]; terminalOnly: boolean; jail?: JailRun };
  /** The first agent's suggest_command, when it has one. */
  suggestCommand(): ToolDefinition | undefined;
}

/** One agent:submit with `compare` owes exactly one agent:compare-done. The
 *  ticket carries that obligation. The first agent settles it while the
 *  question is still its own — refused, cancelled, or failed before the
 *  context was built; once the second agent took it, only the second agent
 *  settles it, when its answer ends. Settling is idempotent: exactly once,
 *  whatever happened. `error` is set when the second agent failed or was
 *  cancelled; a refused question settles without one — the refusal is already
 *  on the first agent's bus. */
export class CompareTicket {
  private state: "pending" | "taken" | "settled" = "pending";

  constructor(
    readonly target: CompareTarget,
    private readonly emit: (error?: string) => void,
  ) {}

  /** Still the first agent's to settle. */
  get pending(): boolean {
    return this.state === "pending";
  }

  /** The second agent took the question; only it settles the ticket now. */
  take(): void {
    if (this.state === "pending") this.state = "taken";
  }

  /** The first agent refused the question: done, without an error. */
  refused(): void {
    this.settleFromFirst();
  }

  /** Cancelled before the second agent began. */
  cancelled(): void {
    this.settleFromFirst("cancelled");
  }

  /** Failed before the second agent could start. */
  failed(message: string): void {
    this.settleFromFirst(message);
  }

  private settleFromFirst(error?: string): void {
    if (this.state !== "pending") return;
    this.state = "settled";
    this.emit(error);
  }

  /** The second agent's settle: its answer ended — finished, failed or
   *  cancelled — or it could not start. */
  done(error?: string): void {
    if (this.state === "settled") return;
    this.state = "settled";
    this.emit(error);
  }
}

/** The resolved plan for one answer, computed synchronously at the handover. */
interface AnswerPlan {
  /** What the child host is created with, and cannot change afterwards. */
  host: Omit<SideHostOptions, "llmClient">;
  /** The same as one comparable string: a question with another key needs a
   *  new child host. */
  hostKey: string;
  reasoningParams: Record<string, unknown>;
  terminalOnly: boolean;
  jail?: JailRun;
}

interface CompareState {
  host: SideHost | null;
  hostKey: string | null;
  /** The second agent's own messages, stored after every answer; null when it
   *  has not answered yet — the next question then starts from the first
   *  agent's conversation as it is then. */
  messages: AgentShMessage[] | null;
  controller: AbortController | null;
}

export class CompareAgent {
  private state: CompareState = { host: null, hostKey: null, messages: null, controller: null };
  /** Bumped by every handover, cancel, drop and dispose; async work checks it
   *  after each await, so superseded work settles its ticket and stops. */
  private generation = 0;
  /** The child host answers one question at a time; this serializes them. */
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly services: CompareServices) {}

  /** A submit with `compare`: open the ticket that owes one compare-done. The
   *  model is looked up at the handover, not here — a refused question still
   *  owes its done, and the lookup must happen only where the answer starts. */
  begin(target: CompareTarget): CompareTicket {
    return new CompareTicket(target, (error) => {
      this.services.bus.emit("agent:compare-done", error !== undefined ? { error } : {});
    });
  }

  /** Hand a question over: the first agent built its context, and the second
   *  agent answers the same question now. Never throws. Reads the
   *  run-dependent services synchronously, before the first await. */
  answer(ticket: CompareTicket, question: CompareQuestion): void {
    if (!ticket.pending) return;
    if (this.disposed) {
      ticket.done("cancelled");
      return;
    }
    let plan: AnswerPlan | null;
    try {
      plan = this.plan(ticket);
    } catch (e) {
      ticket.done(e instanceof Error ? e.message : String(e));
      return;
    }
    if (!plan) return; // the lookup failed; the ticket is already settled
    ticket.take();
    // A new question supersedes a running or pending answer of the second
    // agent, the way a new submit cancels the first agent's previous run.
    const gen = ++this.generation;
    this.state.controller?.abort();
    const run = () => this.runAnswer(ticket, question, plan, gen);
    this.chain = this.chain.then(run, run);
  }

  /** Resolve everything the answer needs, the way config:switch-model looks a
   *  model up. Settles the ticket and returns null when the second agent
   *  cannot run: an unknown model, or none without an endpoint. */
  private plan(ticket: CompareTicket): AnswerPlan | null {
    const target = ticket.target;
    const model = this.services.models().find((m) => m.id === target.id && m.provider === target.provider);
    if (!model) {
      ticket.done(`Unknown model: ${target.provider}:${target.id}`);
      return null;
    }
    const endpoint = this.services.endpoint(model);
    if (!endpoint) {
      ticket.done(`No endpoint configured for ${target.provider}:${target.id}`);
      return null;
    }
    // Read-only whatever the submit said, and as confined as a read-only side
    // of this run: terminal-only when the submit was, jailed when the run is.
    const side = this.services.sideAccess();
    const tools = [...side.tools];
    const suggest = this.services.suggestCommand();
    if (suggest) tools.push(suggestionTool(suggest));
    // Always all three, also when undefined: a field left out would keep the
    // first agent's, and this key would go to the first provider's address.
    const forkOverrides: Partial<LlmClientConfig> = {
      apiKey: endpoint.apiKey,
      baseURL: endpoint.baseURL,
      requestBody: this.services.requestBody(model.provider),
    };
    const host = {
      cwd: this.services.cwd(),
      model,
      endpoint,
      tools,
      toolMode: this.services.toolMode(),
      compaction: this.services.compaction(),
      forkOverrides,
    };
    return {
      host,
      hostKey: JSON.stringify([host.cwd, model, forkOverrides, tools.map((t) => t.name), host.toolMode, host.compaction]),
      reasoningParams: this.services.reasoningParams(model, endpoint, this.services.thinkingLevel()),
      terminalOnly: side.terminalOnly,
      ...(side.jail ? { jail: side.jail } : {}),
    };
  }

  /** One answer of the second agent, serialized on the chain. Every exit
   *  settles the ticket exactly once, and no failure escapes. */
  private async runAnswer(ticket: CompareTicket, question: CompareQuestion, plan: AnswerPlan, gen: number): Promise<void> {
    try {
      if (gen !== this.generation || this.disposed) {
        ticket.done("cancelled");
        return;
      }
      let host = this.state.host;
      // Another model, folder, key or set of tools: the conversation goes on,
      // the host does not.
      if (host && this.state.hostKey !== plan.hostKey) {
        void host.dispose().catch(() => {});
        host = null;
        this.state.host = null;
        this.state.hostKey = null;
      }
      if (!host) {
        let created: SideHost;
        try {
          // Loaded on first use: the runtime imports the loop, so a static
          // import would be a cycle.
          const { createSideHost } = await import("./side-quest.js");
          created = await createSideHost({ ...plan.host, llmClient: this.services.llmClient });
        } catch (e) {
          ticket.done(e instanceof Error ? e.message : String(e));
          return;
        }
        if (gen !== this.generation || this.disposed) {
          void created.dispose().catch(() => {});
          ticket.done("cancelled");
          return;
        }
        host = created;
        this.state.host = host;
        this.state.hostKey = plan.hostKey;
      }
      const { id, provider } = ticket.target;
      // Before anything of the answer is on the child's bus. Emitted for every
      // answer; the bus is the same object while the same host serves.
      this.services.bus.emit("agent:compare-started", { bus: host.bus, id, provider });
      const controller = new AbortController();
      this.state.controller = controller;
      let error: string | undefined;
      try {
        const result = await host.answer(question.text, {
          // Its own messages once it has any; the first question starts from
          // the copy of the first agent's conversation.
          history: this.state.messages ?? question.history,
          systemPrompt: question.systemPrompt,
          ...(question.appendSystemPrompt ? { appendSystemPrompt: question.appendSystemPrompt } : {}),
          readOnly: true,
          ...(plan.terminalOnly ? { terminalOnly: true } : {}),
          ...(plan.jail ? { jail: plan.jail } : {}),
          reasoningParams: plan.reasoningParams,
          signal: controller.signal,
        });
        error = result.error;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      } finally {
        // Its messages survive to the next question, stored the way a side's
        // quest stores them — send-shaped, so no dangling tool calls.
        if (this.state.host === host) {
          try {
            this.state.messages = host.messages();
          } catch { /* the host is already gone */ }
        }
        if (this.state.controller === controller) this.state.controller = null;
        ticket.done(controller.signal.aborted ? "cancelled" : error);
      }
    } catch (e) {
      ticket.done(e instanceof Error ? e.message : String(e));
    }
  }

  /** Cancel the running answer and any pending one — agent:cancel-request.
   *  The second agent itself (host, messages) stays for the next question. */
  cancel(): void {
    if (this.disposed) return;
    this.generation++;
    this.state.controller?.abort();
  }

  /** Forget the second agent: a running answer is cancelled, the child host
   *  disposed, the messages dropped. The next compare question starts a new
   *  agent from the first agent's conversation as it is then. */
  drop(): void {
    this.generation++;
    const controller = this.state.controller;
    this.state.controller = null;
    controller?.abort();
    const host = this.state.host;
    this.state.host = null;
    this.state.hostKey = null;
    this.state.messages = null;
    if (host) void host.dispose().catch(() => {});
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.drop();
    // Let in-flight work notice the generation change and settle its ticket.
    await this.chain.catch(() => {});
  }
}

/** The second agent's suggest_command: the first agent's description and
 *  schema, so both models see the same tool, but it stages nothing — no
 *  shell:queue-command, nothing on the first agent's bus. The command reaches
 *  the user as a suggestion through the child host's own tool events; the
 *  result only tells the model so. */
function suggestionTool(source: ToolDefinition): ToolDefinition {
  return {
    name: "suggest_command",
    description: source.description,
    input_schema: source.input_schema,
    ...(source.showOutput !== undefined ? { showOutput: source.showOutput } : {}),
    ...(source.getDisplayInfo ? { getDisplayInfo: source.getDisplayInfo } : {}),
    ...(source.formatCall ? { formatCall: source.formatCall } : {}),
    async execute(args) {
      const command = String(args.command ?? "").trim().replace(/\n/g, " ");
      return {
        content: command ? `Shown to the user as a suggestion: ${command}` : "No command given; nothing was staged.",
        exitCode: 0,
        isError: false,
      };
    },
  };
}
