# Sidequests and resume: Plan

## Status

Draft from the talk on 2026-12-19. Replaces `resume_plan.md` (its resume part is step 6 here).
Done: steps 1-6 (quest tree `src/agent/quests.ts`; Esc tree `src/shell/quest-tree.ts`; parallel sides
`src/agent/side-quest.ts`, `src/shell/side-panels.ts`; resume `src/agent/conversation-store.ts`,
`src/shell/relative-time.ts`; docs). Checked in fish and bash with a scripted model. Open: step 7.

## Problem

A question on the side ("why is the bus synchronous?") lands in the main conversation and stays
there: the agent carries it into every later turn. Today Esc on an empty agent prompt lists earlier
prompts, but going back to one forgets every answer after it. There is no way to ask on the side
and come back, and no way to pick up a conversation from an earlier agent-sh run.

## Goals

- Esc on an empty agent prompt shows the conversation as a tree: main and its sidequests.
- A sidequest starts after the answer of a prompt you pick, and main stays as it was.
- Going back from a sidequest to main (or to the quest it came from) asks: bring a summary, or leave
  main alone.
- `/side <question>` asks on the side while main keeps working, in a panel over the terminal.
- Esc on an empty conversation lists earlier conversations of this folder and resumes one.
- ash first. claude-code, pi and Vibe keep today's flat go-back list (a bonus later).

## Non-Goals

- Sidequests and resume on claude-code, pi, Vibe and ACP backends.
- Making a running side the main view while main runs (needs a quest id on every agent event).
- Graying lines already printed in the scrollback: only the tree view grays.
- Merging a sidequest's file changes into main: sides in the panel are read-only.

## Decision

A change to the ash engine and the shell's input handling in this repository (a project feature,
not a config or patch). The quest tree lives in ash's `AgentLoop`, the shell asks it over the bus.

## Design

### Words

- **quest**: one line of conversation. `main` is the first; every other one is a **sidequest**.
- **fork point**: the prompt of the parent quest whose answer a sidequest starts after.

### Data (ash, `src/agent/agent-loop.ts`)

- Each quest holds a full copy of its messages (the shared part is copied at the fork), its id
  (`main` for the first), its parent id, the prompt id of its fork point, and a pending summary.
  Full copies keep sides correct when main compacts or goes back later.
- The active quest's messages are the `LiveView`; switching stores the current messages in their
  quest and loads the target's (like `restore`), and clears the file-read cache.
- The tree has a plain JSON form (version 1) so step 6 can save it.
- `agent:reset-session` (new folder, a switch turned over) drops the tree: a new main.

### Bus contract (`src/agent/events.ts`)

- `agent:get-quests` (sync pipe) → `{ quests: QuestInfo[] }`, answered by ash only:
  `{ id, parentId: string | null, forkPromptId: string | null, prompts: {id, text}[], active: boolean,
  running?: boolean, title?: string }`. `prompts` are the quest's own prompts after its fork point
  (all of them for main). Answered while ash is busy too.
- `agent:quest-start { fromPromptId }`: a new sidequest of the quest holding that prompt, starting
  after that prompt's answer; it becomes the active quest. Refused while ash is busy.
- `agent:quest-switch { id, summary?: boolean }`: the quest `id` becomes active. With `summary`
  (only when `id` is an ancestor of the active quest), first the active quest's model writes a short
  summary of the side (no tools), which is printed in full; it is kept as the target's pending summary.
  The summary request and answer do not stay in the side's history. Refused while ash is busy.
- A pending summary goes in front of that quest's next prompt as
  `<sidequest_summary>…</sidequest_summary>`, like `<query_context>`; `stripContextWrappers`
  strips it for display.
- `agent:rewind` and `agent:get-prompts` act on the active quest. Going back in a quest forgets the
  sidequests that branched off the forgotten part.

### Esc tree (`src/shell/input-handler.ts`, `tui-input-view.ts`)

```
main
├─ fix the failing build
├─ add a test for the parser
│  └─ ◇ why is the bus synchronous?      2 prompts
└─ refactor the parser                   ● here
⏎ choose · Esc leave
```

- Oldest at the top; the selection starts on the row where you are.
- The active quest's path is expanded (its prompts listed); other sidequests are one row (first
  prompt, number of prompts) drawn grayer than normal rows; a running one says `running`.
- Enter on a prompt: a menu with `sidequest from here` and `go back and edit this prompt` (today's
  go back, forgets what came after). Going back is only offered for prompts of the active quest.
- Enter on an ancestor quest (main while you are in a side): `back to main with a summary` and
  `back to main, leave main alone` (named after the target).
- Enter on another sidequest: switch into it and continue it.
- Backends that do not answer `agent:get-quests` keep today's flat list.
- The prompt line shows a dim `side` while a sidequest is active (not a ← picker segment).

### `/side` in a panel (step 4)

- `/side <question>` (also typed while ash is answering, then not queued into main) starts a side
  from the active quest's last finished answer and opens it in a `FloatingPanel` over the terminal.
  Main keeps working behind it; its output is held and shown when the panel closes.
- The side runs on its own child agent host (as `runSubagent` builds one, with `history`), the key's
  model, read-only tools. It is a quest in the tree (parent: the active quest), `running` while it runs.
- The panel has its own input: Enter sends a follow-up to the side, Esc closes the panel (the side
  keeps running and its answers are kept).
- Esc tree → a panel side: while ash is busy, its panel opens again; when idle, it becomes the active
  quest in the main view, with the key's normal access. The tree cannot open during a turn (the line
  under the turn has no room for it): there, Esc on the empty line opens the last side panel again.
- Drawing: a second tui-renderer bound to the child host's bus with the panel as its `agent`
  surface; if that cannot work, the panel shows the side's tool lines and rendered answers.

### Resume (step 6)

- ash saves the whole tree after each finished turn and each quest switch to
  `~/.agent-sh/conversations/<folder-hash>/<conversation-id>.json` (and a small `index.json` per
  folder for listing): the folder, the key that started it,
  created and updated time, the first prompt, the tree. Files and the folder are private (0600/0700).
- Esc on an empty prompt with no conversation yet: the earlier conversations of this folder that
  this key started, newest first (when, first prompt, prompts and sidequests). Enter restores the
  tree and its active quest; Esc leaves the mode as today. Backspace still leaves at once.
- In a conversation, the tree's last row is `earlier conversations…`, which opens the same list.
- The list shows the newest 30; files are kept.

### Failure modes

- Switching or starting a quest while ash answers: refused with a `ui:error`, as rewind is.
- A summary turn that fails: the switch still happens, without a summary, and the error is shown.
- A saved file that cannot be read: left out of the list, not deleted.

## Validation

- Full suite: `nix develop -c npm test` (builds with `tsc` first).
- New unit tests: `tests/agent/quests.test.ts` (tree, switch, summary, rewind dropping sides, reset),
  `tests/shell/input-handler.test.ts` (tree rows, menus, flat list for other backends), tests for
  `/side` and for resume (save, list, restore) next to them.
- Manual in fish (the owner's shell) and bash: a scripted model as in `scripts/tour-pictures.mjs`;
  Esc tree, sidequest, back with a summary, `/side` while an answer runs, resume after restart.

## Rollout

1. ash quest tree and bus contract, with tests.
2. Esc tree view, menus and the `side` marker in the shell, with tests.
3. Docs for steps 1-2: README step 2, `docs/usage.md`, `man/agent-sh.1`, `--help`, CHANGELOG.
4. `/side`: the parallel read-only side on a child host, in a panel; tree integration.
5. Docs for `/side`.
6. Resume: saving, the list on Esc, `earlier conversations…`, restore; tests and docs.
7. Owner: tries it in fish, reviews, pushes (only the owner pushes).

## Open Decisions

- Resume list: only this key's conversations (planned) or every key's in this folder.
- Old session files: kept forever (planned) or pruned after N per folder.
- Sidequests on claude-code (`--fork-session`), pi (`fork`/`clone`/`switch_session`) and Vibe
  (`session/fork`): later.

## Implementation Prompt

Work in `/home/one/projects/agent-shf` and read its `CLAUDE.md` first (commit style, tests, fish).
Build `sidequest_plan.md` step by step in the order of its Rollout, ash only. Each step: implement,
add tests, run `nix develop -c npm test`, commit with an `agent: …` message, and update the Status
section. Keep the bus contract of the plan; for shell-facing steps, check the behaviour in fish.
