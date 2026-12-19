/**
 * The quest tree: main and its sidequests. Each quest holds a full copy of
 * its messages; the active quest's messages are the loop's LiveView, passed
 * in where the tree needs them. Pure — no bus, no I/O, easy to unit-test.
 */
import { randomUUID } from "node:crypto";
import type { AgentShMessage } from "./llm-client.js";

export interface QuestPrompt {
  id: string;
  text: string;
}

/** One row of agent:get-quests. running marks a panel side whose answer is
 *  running; title is for a later step. */
export interface QuestInfo {
  id: string;
  parentId: string | null;
  forkPromptId: string | null;
  prompts: QuestPrompt[];
  active: boolean;
  running?: boolean;
  title?: string;
}

export interface Quest {
  id: string;
  parentId: string | null;
  /** The prompt of the parent quest whose answer this quest starts after. */
  forkPromptId: string | null;
  /** Full copy. For the active quest the LiveView is authoritative; this is
   *  the copy stored when the quest was left. */
  messages: AgentShMessage[];
  /** Written by a switch with summary; rides in front of the next prompt. */
  pendingSummary: string | null;
}

/** Plain JSON form (version 1) so a later step can save the tree to disk. */
export interface QuestTreeJson {
  version: 1;
  activeId: string;
  quests: Array<{
    id: string;
    parentId: string | null;
    forkPromptId: string | null;
    messages: AgentShMessage[];
    pendingSummary: string | null;
  }>;
}

/** The prompt id a message carries (meta.promptId), if any. */
export function promptIdOf(message: AgentShMessage): string | null {
  const meta = message.meta as { promptId?: unknown } | undefined;
  return typeof meta?.promptId === "string" ? meta.promptId : null;
}

/** A prompt as listed: the id plus the typed text (meta.prompt). */
function promptOf(message: AgentShMessage): QuestPrompt | null {
  const meta = message.meta as { promptId?: unknown; prompt?: unknown } | undefined;
  return typeof meta?.promptId === "string" && typeof meta.prompt === "string"
    ? { id: meta.promptId, text: meta.prompt }
    : null;
}

/** The prompts in messages, oldest first. */
export function promptsIn(messages: AgentShMessage[]): QuestPrompt[] {
  return messages.flatMap((m) => {
    const p = promptOf(m);
    return p ? [p] : [];
  });
}

/** Index of the next prompt message at or after `from`, or messages.length. */
function nextPromptIndex(messages: AgentShMessage[], from: number): number {
  for (let i = from; i < messages.length; i++) {
    if (promptIdOf(messages[i]!) !== null) return i;
  }
  return messages.length;
}

export class QuestTree {
  private quests = new Map<string, Quest>();
  activeId = "main";

  constructor() {
    this.quests.set("main", { id: "main", parentId: null, forkPromptId: null, messages: [], pendingSummary: null });
  }

  get active(): Quest {
    return this.quests.get(this.activeId)!;
  }

  get(id: string): Quest | undefined {
    return this.quests.get(id);
  }

  /** Oldest first: main, then sidequests in the order they were started. */
  all(): Quest[] {
    return [...this.quests.values()];
  }

  /** True when ancestorId is a strict ancestor of questId. */
  isAncestor(ancestorId: string, questId: string): boolean {
    let cur = this.quests.get(questId)?.parentId ?? null;
    while (cur !== null) {
      if (cur === ancestorId) return true;
      cur = this.quests.get(cur)?.parentId ?? null;
    }
    return false;
  }

  /** A quest's messages: the LiveView's for the active quest, the stored copy else. */
  messagesOf(id: string, liveMessages: AgentShMessage[]): AgentShMessage[] {
    if (id === this.activeId) return liveMessages;
    return this.quests.get(id)?.messages ?? [];
  }

  /** A quest's own prompts: after its fork point (all of them for main). */
  promptsOf(id: string, liveMessages: AgentShMessage[]): QuestPrompt[] {
    const quest = this.quests.get(id);
    if (!quest) return [];
    const messages = this.messagesOf(id, liveMessages);
    if (quest.forkPromptId === null) return promptsIn(messages);
    const at = messages.findIndex((m) => promptIdOf(m) === quest.forkPromptId);
    // Fork prompt gone (compaction): best effort, list what is there.
    return promptsIn(at < 0 ? messages : messages.slice(at + 1));
  }

  /** The agent:get-quests answer. Answered while the loop is busy too. */
  infos(liveMessages: AgentShMessage[]): QuestInfo[] {
    return this.all().map((q) => ({
      id: q.id,
      parentId: q.parentId,
      forkPromptId: q.forkPromptId,
      prompts: this.promptsOf(q.id, liveMessages),
      active: q.id === this.activeId,
    }));
  }

  /**
   * Start a sidequest of the quest holding prompt fromPromptId, after that
   * prompt's full answer (everything before the next prompt message). The new
   * quest is added but not yet active; activate() makes it active.
   */
  start(liveMessages: AgentShMessage[], fromPromptId: string): { ok: true; quest: Quest } | { ok: false; error: string } {
    let holder: Quest | undefined;
    let messages: AgentShMessage[] = [];
    for (const q of this.all()) {
      const ms = this.messagesOf(q.id, liveMessages);
      if (ms.some((m) => promptIdOf(m) === fromPromptId)) {
        holder = q;
        messages = ms;
        break;
      }
    }
    if (!holder) return { ok: false, error: "That prompt is no longer in the conversation." };
    const at = messages.findIndex((m) => promptIdOf(m) === fromPromptId);
    const cut = nextPromptIndex(messages, at + 1);
    const quest: Quest = {
      id: randomUUID(),
      parentId: holder.id,
      forkPromptId: fromPromptId,
      messages: structuredClone(messages.slice(0, cut)),
      pendingSummary: null,
    };
    this.quests.set(quest.id, quest);
    return { ok: true, quest };
  }

  /**
   * Start a panel side of the active quest: its parent is the active quest,
   * its fork point the active quest's last finished prompt (forkPromptId),
   * and its messages the shared prefix up to that prompt's answer — empty
   * when forkPromptId is null (nothing has finished yet). Added but not
   * active: the side runs on its own child host, and its messages are stored
   * here after each answer.
   */
  startSide(liveMessages: AgentShMessage[], forkPromptId: string | null): Quest {
    let messages: AgentShMessage[] = [];
    if (forkPromptId !== null) {
      const at = liveMessages.findIndex((m) => promptIdOf(m) === forkPromptId);
      if (at >= 0) messages = structuredClone(liveMessages.slice(0, nextPromptIndex(liveMessages, at + 1)));
    }
    const quest: Quest = {
      id: randomUUID(),
      parentId: this.activeId,
      forkPromptId,
      messages,
      pendingSummary: null,
    };
    this.quests.set(quest.id, quest);
    return quest;
  }

  /** Drop a quest and its children — a side whose host failed to start. The
   *  active quest is never dropped. */
  drop(id: string): void {
    if (id === this.activeId) return;
    this.dropQuest(id);
  }

  /**
   * Store the LiveView's messages in the active quest and make `id` active.
   * Returns the new active quest's messages to load, or null when unknown.
   */
  activate(id: string, liveMessages: AgentShMessage[]): AgentShMessage[] | null {
    const target = this.quests.get(id);
    if (!target) return null;
    this.active.messages = structuredClone(liveMessages);
    this.activeId = id;
    return target.messages;
  }

  /**
   * Cut the active quest back to just before prompt promptId, dropping the
   * sidequests (and their children) whose fork point is in the forgotten part.
   * Returns the kept messages, or null when the prompt is not there.
   */
  rewind(liveMessages: AgentShMessage[], promptId: string): AgentShMessage[] | null {
    const at = liveMessages.findIndex((m) => promptIdOf(m) === promptId);
    if (at < 0) return null;
    this.dropForkedIn(this.activeId, liveMessages, at);
    return liveMessages.slice(0, at);
  }

  /** Drop the children of quest `id` forked at messages[at..], with theirs. */
  private dropForkedIn(id: string, messages: AgentShMessage[], at: number): void {
    for (const child of this.all()) {
      if (child.parentId !== id || child.forkPromptId === null) continue;
      const forkAt = messages.findIndex((m) => promptIdOf(m) === child.forkPromptId);
      // A fork point not found is kept: it may predate the cut.
      if (forkAt >= at) this.dropQuest(child.id);
    }
  }

  private dropQuest(id: string): void {
    for (const q of this.all()) {
      if (q.parentId === id) this.dropQuest(q.id);
    }
    this.quests.delete(id);
  }

  /** The plain JSON form. liveMessages is the active quest's. */
  toJSON(liveMessages: AgentShMessage[]): QuestTreeJson {
    return {
      version: 1,
      activeId: this.activeId,
      quests: this.all().map((q) => ({
        id: q.id,
        parentId: q.parentId,
        forkPromptId: q.forkPromptId,
        messages: structuredClone(q.id === this.activeId ? liveMessages : q.messages),
        pendingSummary: q.pendingSummary,
      })),
    };
  }

  /** Load a tree from its JSON form. Throws on an unsupported shape. */
  static fromJSON(json: QuestTreeJson): QuestTree {
    if (json?.version !== 1 || !Array.isArray(json.quests)) throw new Error("Unsupported quest tree");
    const tree = new QuestTree();
    tree.quests.clear();
    for (const q of json.quests) {
      if (typeof q?.id !== "string" || tree.quests.has(q.id)) throw new Error("Unsupported quest tree");
      tree.quests.set(q.id, {
        id: q.id,
        parentId: typeof q.parentId === "string" ? q.parentId : null,
        forkPromptId: typeof q.forkPromptId === "string" ? q.forkPromptId : null,
        messages: structuredClone(Array.isArray(q.messages) ? q.messages : []),
        pendingSummary: typeof q.pendingSummary === "string" ? q.pendingSummary : null,
      });
    }
    if (!tree.quests.has(json.activeId)) throw new Error("Quest tree has no active quest");
    tree.activeId = json.activeId;
    return tree;
  }
}
