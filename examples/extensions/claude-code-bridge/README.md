# claude-code-bridge

Runs Claude Code as an agent-sh backend. The bridge starts the `claude` program you have installed, one process per query (`claude -p`), and speaks Claude Code's stream-json format over its stdin and stdout. Claude Code brings its own models, tools, settings and login — agent-sh just provides the terminal.

## Install (npm)

```bash
agent-sh install claude-code-bridge
```

This copies the bundled extension into `~/.agent-sh/extensions/claude-code-bridge`; it has no npm dependencies, so nothing is installed. An older copy from before the bridge ran `claude` itself (one with a `node_modules` holding the Agent SDK) stays as it is: replace it with `agent-sh install claude-code-bridge --force`. `agent-sh uninstall claude-code-bridge` removes it.

It runs the `claude` on your PATH, or the one `executable` names (below), so install Claude Code itself (for example `npm install -g @anthropic-ai/claude-code`, or `pkgs.claude-code` on NixOS). Claude Code's updates come with your `claude` — agent-sh does not update this bridge.

## Install (NixOS)

The agent-sh flake builds this extension as a store package, like `.#pi-bridge` and `.#acp-bridge` a plain copy:

```bash
nix build .#claude-code-bridge
```

The output is the complete extension tree — `package.json`, `index.ts`, `suggest-command-mcp.js`, `restrict-hook.js` — so it can be symlinked read-only into `~/.agent-sh/extensions/`. On hosts managed with hjem:

```nix
".agent-sh/extensions/claude-code-bridge".source =
  "${inputs.agent-shf.packages.${pkgs.system}.claude-code-bridge}";
```

A link to an older store path keeps that copy: after `nix flake update agent-shf`, link the new package again. Claude Code itself comes from your system (whatever package or profile puts `claude` on PATH, e.g. `pkgs.claude-code`), not from this package.

## Configure

Use it as the default backend, or switch at runtime with `/backend claude-code`:

```json
{
  "defaultBackend": "claude-code",
  "claude-code": {
    "model": "opus",
    "models": ["opus", "sonnet", "haiku"],
    "agents": ["orchestrator"],
    "executable": "/run/current-system/sw/bin/claude"
  }
}
```

All `claude-code` keys are optional:

- `model`: the model to start with (default: Claude Code's own default). `/model <id>` switches for the session; aliases (`opus`, `sonnet`, `haiku`) and full model ids both work.
- `models`: what `/model` completes. Default: the list the installed Claude Code reports during background discovery (without `default` and `overflow` entries), or `opus`, `sonnet`, `haiku` when discovery does not answer. This setting wins over the discovered list.
- `agents`: the agents the ← picker's agent switch offers (default: the names Claude Code reported on its last start — yours, the project's, plugins', and built-ins such as `general-purpose`, `Explore`, `Plan`).
- `executable`: the Claude Code program to run. Default: `claude` on PATH.

Authentication is Claude Code's own: `claude login`, or `ANTHROPIC_API_KEY` in the environment.

### Discovered models and thinking

When the backend starts, the bridge makes one no-prompt initialize request in the background, with a 5-second timeout. It retains only the allowlisted model fields and `claude_code_version`; the account data in the same response is not logged or saved. No answer or an error leaves the fixed-model behavior in place. The discovered display names label the prompt and picker while ids such as `opus` stay unchanged, and each query's `system/init` corrects the label when the resolved model differs. Your top-level `modelLabels` still win over a backend label.

The current model's `supportedEffortLevels` become its thinking levels, with `default` first. `default` leaves `--effort` out; a chosen level passes `--effort=<level>` for that key's query, and an unsupported level is omitted with one warning per model and level. Agent runs leave both `--model` and `--effort` out unless the key explicitly sets a thinking level. A model with no reported levels has no thinking picker.

Discovery also tries `--thinking-display=summarized`, so `outputMode: "think"` can show Claude's thinking text. If the installed CLI calls that hidden option unknown, the bridge repeats discovery without it and leaves it out of queries.

### Presets and modes

As an `agentPresets` entry, claude-code is one ↑/↓ away from your other backends:

```json
{
  "agentPresets": [
    { "label": "claude opus", "backend": "claude-code", "model": "opus" },
    { "label": "strata qwen", "backend": "ash", "provider": "strata", "model": "qwen3.8-flash-next" }
  ]
}
```

The bridge enforces every agent-mode restriction (see [Agent modes and presets](../../../docs/usage.md#agent-modes-and-presets)), through `claude`'s own flags:

- **readOnly**: only `Read`, `Glob`, `Grep` and `Bash` exist (`--tools`). A `PreToolUse` hook (`restrict-hook.js`, passed with `--settings`) sees every tool call: it rewrites Bash to run inside agent-sh's bubblewrap read-only sandbox (no bubblewrap → no Bash) and denies anything else.
- **terminalOnly**: no built-in tools; Claude answers from `<shell_events>`, any `<agent_events>` from other keys, and the conversation. Long shell output and agent answers stay inline within `shellTerminalOnlyLines`, because this run cannot read the host's spill files.
- **systemPrompt**: appended to Claude Code's system prompt (`--append-system-prompt`), or replacing it (`--system-prompt`, with `systemPromptMode: "replace"`).
- **jail**: each query's Claude Code process starts in agent-sh's jail around the project, so its tools, hooks and MCP servers run there too. `~/.claude` is shared (sessions, credentials, history), but its settings, `CLAUDE.md`, plugins, skills and the scripts your hooks and status line run are read-only, and `~/.claude.json` is a fresh copy at each start whose writes do not come back. In the jail Claude Code asks no permission (the jail is the boundary); with the web off it reaches only Anthropic's API, through agent-sh's proxy, and `WebSearch`/`WebFetch` are off. See [A whole agent in the jail](../../../docs/usage.md#a-whole-agent-in-the-jail).
- **agent**: the query runs as that Claude Code agent (`--agent <name>`): Claude Code uses the prompt, tools and model of the agent file it loads (`~/.claude/agents/<name>.md`, the project's `.claude/agents/`, plugins, built-ins); the bridge does not read the file. The bridge leaves `--model` out of agent runs, so the file's `model:` applies, and leaves `--effort` out too unless the key sets a thinking level. It keeps one session per agent — keys with the same agent, or both without one, share a conversation, and going back (Esc) works per agent. Only with access rw or j: in r and t agent-sh refuses the query (`agent <name> needs rw or j access`), since a restricted run loads no settings and no agent could load; in j the jail reads `~/.claude/agents` read-only, so agents load. An agent key gets no terminal helper prompt; its own `systemPrompt` is still appended (or replaces). Tools: an rw run lets Claude Code use Read, Edit, Write, Bash, Glob, Grep, `suggest_command` and subagents (the `Agent` tool) without asking; other tools an agent lists (WebSearch, WebFetch) are refused in rw, since no one can be asked. In j Claude Code asks nothing (WebSearch and WebFetch only with the web on). An agent whose `tools:` list leaves out `mcp__agent-sh__suggest_command` cannot stage commands at your prompt.

Restricted runs load no user/project settings, plugins or MCP servers (`--setting-sources=`, `--strict-mcp-config`), so nothing can hand the model a tool outside that list. In every run Claude has `suggest_command` to stage a command at your shell prompt: `suggest-command-mcp.js` is a small MCP server `claude` starts (`--mcp-config`), and agent-sh sees the call in Claude Code's output.

## What works under claude-code

agent-sh's per-query context producers are inlined into the prompt before each query: `<shell_events>` from `shell-context` and `<agent_events>` with unseen answers from other backend + agent conversations in the same folder. Claude Code therefore sees recent shell activity and other keys' answers even though it doesn't subscribe to agent-sh's bus directly. Jailed runs get long answers inline too, since the host's spill directory is not readable there.

Claude Code runs in the agent's folder: the git root of the folder your shell was in when you opened the mode (or that folder itself outside git), fixed for as long as the mode is open — a later `cd` in the terminal doesn't move it — so claude-code's tools (Bash, Read, etc.) operate there. Opening the mode from another project starts a new Claude Code conversation in that project.

The session survives backend switches: switching to another backend and back resumes the same Claude Code conversation (`--resume`). Going back to an earlier prompt (Esc) resumes a fork of the session just before it (`--resume-session-at`, `--fork-session`).

Cancelling (Ctrl-C) sends `claude` an interrupt: it ends the turn, keeping what was said so far.

A usage limit or an API error ends the turn with Claude Code's own message, also when it comes in the middle of an answer. When the API is overloaded or cannot be reached, Claude Code tries again by itself, up to 10 times; before each wait of 5 s or more agent-sh says why, which try comes next and when.

Background subagents keep working: Claude Code runs the subagents it starts in the background, the main turn ends while they work, and their results start a new turn. The bridge waits until no background subagent runs and the turns their results start are done — it used to stop `claude` 10 s after the main turn, killing a subagent still at work. Ctrl-C still stops it all.

## What this bridge is

A protocol translator between Claude Code's stream-json messages and agent-sh's bus events. Claude Code uses its own built-in tools (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`); the bridge adds only `suggest_command` and the read-only/terminal-only restrictions above. It needs no npm packages: the bridge, its MCP server and its hook are plain Node.
