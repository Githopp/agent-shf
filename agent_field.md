# Agent field: run a key as a Claude Code agent

## Goal
A key in `agentModes` can name a Claude Code agent:
`"+": { "backend": "claude-code", "agent": "orchestrator" }`. Its queries then run like
`claude --agent orchestrator`: Claude Code uses the prompt, the tool list and the model of
`~/.claude/agents/orchestrator.md` (or of the project's `.claude/agents/`). The ← picker gets an
`agent` segment: ↑/↓ step `none` (plain Claude) and the agents that the backend reports. The pick
is saved per key, like `thinking`.

First user: the orchestrator of nixos_system_flake (`hosts/alpha/dots/claude/agents/orchestrator.md`).
Opus plans and reviews; its `vibe-coder` subagent hands the code to Mistral Vibe in `jailed-vibe`.

## What exists
- SDK (`@anthropic-ai/claude-agent-sdk` 0.3.337):
  - The query option `agent` is the same as `--agent`. The agent must be defined in the `agents`
    option or in the settings that the run loads.
  - Without `settingSources`, the SDK loads all sources, like the CLI.
  - The first message of each run (`type: "system"`, `subtype: "init"`) has `agents?: string[]`:
    the names of all agents that Claude Code loaded for that folder (user, project, plugins,
    built-in).
  - `Query.supportedAgents()` gives name, description and model, but only for a running query.
- Bridge (`examples/extensions/claude-code-bridge/index.ts`):
  - `runOptions()` builds the SDK options. An rw run gives no `settingSources`, so Claude Code
    finds the user and project agents. A restricted run (r, t) gives `settingSources: []`, so no
    agent is found there. A jailed run (j) sees `~/.claude` read-only, so agents load.
  - One `sessionId` / `resumeAt` / `turns` for all queries; `onReset` and `onRewind` change them;
    `case "result"` stores the session id.
  - `agent:register-backend` with `capabilities` and `models()`. Settings: `claude-code.model`,
    `models`, `executable`.
- Core:
  - `BackendCapabilities` and `BackendRegistration` in `src/core/event-bus.ts`; the
    `backend:capabilities` and `backend:models` handlers in `src/core/index.ts`.
  - `AgentModeConfig` in `src/core/settings.ts`.
  - The `agent:submit` type in `src/agent/events.ts`.
  - `src/shell/agent-modes.ts`: `Need`, `NEED_TEXT`, `modeNeeds()`, `routeQuery()` (gives a query
    to ash only when ash has all needs), the submit check that refuses a mode whose needs the
    active backend lacks, `segmentPicker()` with `order()` and `commit()`, the mode card.
  - `agent-modes:save` (`src/shell/events.ts`) and its writer in `src/shell/key-setup.ts`.
  - Commit fb98b1e (thinking level in the ← picker, saved per key) is the model for step 4: the
    same files and the same tests.

## Decisions
- Claude Code finds the agent files. agent-sh and the bridge do not parse `.md` files.
- An agent is not a model. It gets its own mode field and its own picker segment. It does not go
  into `models()`, `/model` or `agentPresets`.
- `agent` is a need, like `systemPrompt`. A backend without the `agent` capability refuses the
  query with a message; the query never runs without the agent. ash has no agents, so
  `routeQuery()` keeps the query on its backend and the submit check refuses it.
- `agent` works with access rw and j only. In r and t the bridge loads no settings, so the agent
  cannot load: the submit refuses with "agent <name> needs rw or j access". The picker hides the
  agent segment in r and t.
- One Claude Code session per agent. Going from `-` (plain) to `+` (orchestrator) and back must
  not mix the two conversations.
- The picker list: `none`, then the names in `claude-code.agents` when that setting exists, else
  the names from the last init message. Before the first claude-code query of an agent-sh run
  without that setting, the list holds only `none` and the agents that keys name already.

## Steps
1. Core contract (commit):
   - `agent?: boolean` in `BackendCapabilities`; `agents?: () => string[]` in
     `BackendRegistration`; a `backend:agents` handler in `src/core/index.ts`, like
     `backend:models`.
   - `agent?: string` in `AgentModeConfig` (doc comment: the Claude Code agent this key runs as;
     only for backends with the `agent` capability).
   - `agent?: string` in the `agent:submit` type.
   - `agent-modes.ts`: `agent` in `Need` / `NEED_TEXT` ("a Claude Code agent") and in
     `modeNeeds()`; the mode state carries `agent`; `agent:submit` sends it when it is set; a
     key with `agent` and readOnly or terminalOnly is refused.
   - Tests: `tests/shell/agent-modes.test.ts` (the field reaches `agent:submit`; a backend
     without the capability refuses; r and t refuse), `tests/core/` for `backend:agents`.
2. Bridge (commit):
   - Capability `agent: true`.
   - `runOptions()`: pass `agent: e.agent` in rw and j runs. Throw a clear error when a
     restricted run gets an agent (core refuses first; this is the second guard).
   - Sessions per agent: a `Map` from the agent name (`""` for none) to
     `{ sessionId, resumeAt, turns }`. `resume`, `resumeSessionAt`, `onRewind` and
     `agent:get-prompts` use the entry of the query's agent; `onReset` clears all entries.
   - `case "system"` with `subtype: "init"`: keep `agents` as the last seen list.
   - The setting `claude-code.agents: string[]` limits the list, like `models`. The
     registration's `agents()` returns it, else the last seen list.
   - Test first which model wins when `--agent` and `--model` are both given. If `--model` wins,
     leave `model` out of agent runs, so the model of the agent file applies. Write the result
     in a code comment.
   - Tests: `tests/bridges/claude-code-bridge.test.ts` (the options carry `agent`; two agents
     keep two sessions; the init list reaches `agents()`; the setting limits it).
3. Docs (commit): the bridge README (Configure: `agents`; Presets and modes: `agent`),
   `docs/usage.md` "Agent modes and presets", the mode fields in `man/agent-sh.1`, `CHANGELOG.md`
   `[Unreleased]` → `Added`.
4. Picker (commit; model: fb98b1e):
   - A segment `agent` left of `model`: `h  rw  [w]  agent  model  [think]`. It shows when the
     backend of the key has the `agent` capability and the access is rw or j.
   - ↑/↓ step `none` and `backend:agents`; typing filters, as in the model picker.
   - `commit()` puts `agent` in the patch; `agent-modes:save` gets `agent?: string` (`""` is
     none); key-setup writes `agent`, or deletes it for none.
   - Mode card: an `agent` row; the prompt row says "the agent's own (<name>)".
   - Tests: agent-modes, key-setup and input-handler, as in fb98b1e. Check the prompt in fish and
     in bash.
5. nixos_system_flake (after the owner pushed agent-shf):
   - `hosts/alpha/dots/claude/agents/orchestrator.md`: add `mcp__agent-sh__suggest_command` to
     `tools:`, else the agent's tool list hides agent-sh's tool.
   - `hosts/alpha/dots/agent-sh/settings.json`:
     `"+": { "label": "orchestrator", "backend": "claude-code", "agent": "orchestrator" }` and
     `"claude-code": { "agents": ["orchestrator"] }`; the README of that folder.
   - `nix flake update agent-shf`, then `rebuild switch`.

## Checks
- Each step: `nix develop -c npm test`.
- By hand after step 5: start agent-sh in a git project under `~/projects`, type `+`, give a
  small coding task. Claude must call `vibe-coder`, Vibe must run in `jailed-vibe` with no
  permission prompt, and the orchestrator must not write files itself (it has no Edit or Write).
- `-`, then `+`, then `-`: each key continues its own conversation.
- Set `+` to r with ←: the query is refused with the message.

## Open points
- Agent with jail (j): Claude Code runs in agent-sh's jail, and `jailed-vibe` starts a second
  bubblewrap inside it. Test once. If it fails, refuse `agent` with j for now, or document the
  limit.
- Resume for claude-code (not built: resume is ash only so far) must use the per-agent session map
  of step 2.
- Web tools: an rw run allows only Read, Edit, Write, Bash, Glob, Grep and suggest_command
  without a prompt, and the bridge has no `canUseTool`. So WebSearch and WebFetch of the
  orchestrator are probably refused. Decide later if agent runs need them.
- `claude-code.agents` is optional. Without it, the picker also shows `vibe-coder` and the
  built-in agents (general-purpose, Explore, Plan, …), which are not useful as the main session.
