/**
 * The Esc tree's rows, built from the quest list agent:get-quests answers:
 * main and its prompts, each sidequest under the prompt it forked from.
 * Pure — no bus, no I/O, easy to unit-test.
 */
import type { QuestInfo, QuestPrompt } from "../agent/quests.js";
import { truncateToWidth } from "../utils/ansi.js";

/** One row of the tree. Pure data: the input handler decides what Enter does. */
export interface QuestRow {
  /** The tree lines drawn before the name ("" for main, "├─ ", "│  └─ " …). */
  prefix: string;
  name: string;
  description: string;
  /** A collapsed sidequest: drawn grayer than the other rows. */
  dim?: boolean;
  /** The row you are on now: the active quest's last prompt, or its own row
   *  when it has no prompts yet. */
  here?: boolean;
  /** A quest row (main or a sidequest), one of a quest's prompt rows, or the
   *  last row that opens the saved conversations — added by the input
   *  handler when the mode has any, never by buildQuestRows. */
  kind: "quest" | "prompt" | "conversations";
  /** The quest the row names, or the quest holding the prompt; "" for the
   *  conversations row. */
  questId: string;
  /** Prompt rows: the prompt's id and text. */
  promptId?: string;
  promptText?: string;
  /** Quest rows: a strict ancestor of the active quest. */
  ancestor?: boolean;
  /** Quest rows: the name the back-menu uses — "main", or the first prompt shortened. */
  shortName?: string;
}

/** The tree's rows and the active quest's id; null when the list has no
 *  active quest or no root (the caller keeps the flat list then). */
export interface QuestRows {
  rows: QuestRow[];
  activeId: string;
}

/** A prompt as one line: its first non-empty line, trimmed. */
export function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim())?.trim() ?? text;
}

/** A prompt shortened for a menu item or an info line. */
export function shortPromptText(text: string, max = 40): string {
  return truncateToWidth(firstLine(text), max);
}

/** A quest's short name: "main", or its first prompt shortened. */
function shortNameOf(quest: QuestInfo, isRoot: boolean): string {
  if (isRoot) return "main";
  const first = quest.prompts[0];
  return first ? shortPromptText(first.text) : "(empty)";
}

type Node =
  | { kind: "quest"; quest: QuestInfo }
  | { kind: "prompt"; prompt: QuestPrompt; quest: QuestInfo };

/**
 * The rows of the tree, oldest at the top. Main's prompts are always
 * listed; a sidequest on the path from main to the active quest is expanded
 * (its prompts listed under it), every other one is a single dim row (its
 * first prompt, or "(empty)", and "N prompts"). A sidequest whose fork
 * prompt is not listed — its quest is collapsed, or compaction took the
 * prompt away — sits under its parent quest's row instead of vanishing.
 */
export function buildQuestRows(quests: QuestInfo[]): QuestRows | null {
  const byId = new Map(quests.map((q) => [q.id, q]));
  const active = quests.find((q) => q.active);
  const root = quests.find((q) => q.parentId === null);
  if (!active || !root) return null;

  /** The quests whose prompts are listed: main, and the path from main to
   *  the active quest. Every other sidequest is one collapsed row. */
  const expanded = new Set<string>([root.id]);
  const ancestors = new Set<string>();
  const seen = new Set<string>();
  for (let q: QuestInfo | undefined = active; q && !seen.has(q.id); q = q.parentId ? byId.get(q.parentId) : undefined) {
    seen.add(q.id);
    expanded.add(q.id);
    if (q.id !== active.id) ancestors.add(q.id);
  }

  /** Where each sidequest sits: under its fork prompt when that prompt is
   *  listed, else under its parent quest's row. */
  const holderOf = new Map<string, QuestInfo>();
  for (const q of quests) {
    for (const p of q.prompts) holderOf.set(p.id, q);
  }
  const underPrompt = new Map<string, QuestInfo[]>();
  const underQuest = new Map<string, QuestInfo[]>();
  for (const q of quests) {
    if (q.parentId === null) continue;
    const holder = q.forkPromptId ? holderOf.get(q.forkPromptId) : undefined;
    if (holder && expanded.has(holder.id) && q.forkPromptId) {
      const list = underPrompt.get(q.forkPromptId) ?? [];
      list.push(q);
      underPrompt.set(q.forkPromptId, list);
    } else {
      const parent = q.parentId && byId.has(q.parentId) ? q.parentId : root.id;
      const list = underQuest.get(parent) ?? [];
      list.push(q);
      underQuest.set(parent, list);
    }
  }

  const childrenOf = (node: Node): Node[] => {
    if (node.kind === "prompt") {
      return (underPrompt.get(node.prompt.id) ?? []).map((q) => ({ kind: "quest", quest: q }) as Node);
    }
    const kids: Node[] = [];
    if (expanded.has(node.quest.id)) {
      for (const p of node.quest.prompts) kids.push({ kind: "prompt", prompt: p, quest: node.quest });
    }
    for (const q of underQuest.get(node.quest.id) ?? []) kids.push({ kind: "quest", quest: q });
    return kids;
  };

  const rows: QuestRow[] = [];
  const rowOf = (node: Node, prefix: string): QuestRow => {
    if (node.kind === "prompt") {
      return {
        prefix,
        name: firstLine(node.prompt.text),
        description: "",
        kind: "prompt",
        questId: node.quest.id,
        promptId: node.prompt.id,
        promptText: node.prompt.text,
      };
    }
    const q = node.quest;
    const isRoot = q.parentId === null;
    const collapsed = !isRoot && !expanded.has(q.id);
    const parts: string[] = [];
    if (q.running) parts.push("running");
    if (collapsed && q.prompts.length > 0) parts.push(`${q.prompts.length} ${q.prompts.length === 1 ? "prompt" : "prompts"}`);
    const first = q.prompts[0];
    return {
      prefix,
      // An expanded sidequest lists its prompts under it: its row only says
      // what it is. A collapsed one is named by its first prompt.
      name: isRoot ? "main" : collapsed ? `◇ ${first ? firstLine(first.text) : "(empty)"}` : "◇ sidequest",
      description: parts.join(" · "),
      ...(collapsed ? { dim: true } : {}),
      kind: "quest",
      questId: q.id,
      ...(ancestors.has(q.id) ? { ancestor: true } : {}),
      shortName: shortNameOf(q, isRoot),
    };
  };

  const walk = (node: Node, prefix: string, isLast: boolean, isRoot: boolean): void => {
    const rowPrefix = isRoot ? "" : prefix + (isLast ? "└─ " : "├─ ");
    const childPrefix = isRoot ? "" : prefix + (isLast ? "   " : "│  ");
    rows.push(rowOf(node, rowPrefix));
    const kids = childrenOf(node);
    kids.forEach((kid, i) => walk(kid, childPrefix, i === kids.length - 1, false));
  };
  walk({ kind: "quest", quest: root }, "", true, true);

  // The row you are on: the active quest's last prompt, or its own row when
  // it has no prompts yet.
  const last = active.prompts[active.prompts.length - 1];
  const here = (last
    ? rows.find((r) => r.kind === "prompt" && r.questId === active.id && r.promptId === last.id)
    : undefined) ?? rows.find((r) => r.kind === "quest" && r.questId === active.id);
  if (here) {
    here.here = true;
    here.description = here.description ? `${here.description} · ● here` : "● here";
  }

  return { rows, activeId: active.id };
}
