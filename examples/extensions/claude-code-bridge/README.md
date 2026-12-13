# claude-code-bridge

Runs Claude Code as an agent-sh backend using the official [@anthropic-ai/claude-agent-sdk](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk).

## Install (NixOS)

The agent-sh flake builds this extension as a prebuilt store package:

```bash
nix build .#claude-code-bridge
```

The output is the complete extension tree (`package.json`, `index.ts`, resolved `node_modules`), so it can be symlinked read-only into `~/.agent-sh/extensions/`. On hosts managed with hjem:

```nix
".agent-sh/extensions/claude-code-bridge".source =
  "${inputs.agent-shf.packages.${pkgs.system}.claude-code-bridge}";
```

The Nix package leaves out the SDK's bundled Claude Code CLI (eight per-platform packages of ~220 MB each) and uses `claude` from PATH instead, e.g. `pkgs.claude-code`. The SDK is pinned by a standalone lock file, which a daily CI job (`nix/update-bridges.sh`) moves to the newest release, so `nix flake update agent-shf` and a rebuild bring it in. An `agent-sh install`ed copy updates itself instead (see [Updating](../../../docs/usage.md#bridges)).

## Install (npm)

```bash
agent-sh install claude-code-bridge
```

This copies the bundled extension into `~/.agent-sh/extensions/claude-code-bridge` and runs `npm install` for you (including the SDK's bundled CLI). To overwrite an existing install, pass `--force`. To uninstall, run `agent-sh uninstall claude-code-bridge`.

## Configure

Use it as the default backend, or switch at runtime with `/backend claude-code`:

```json
{
  "defaultBackend": "claude-code",
  "claude-code": {
    "model": "opus",
    "models": ["opus", "sonnet", "haiku"],
    "executable": "/run/current-system/sw/bin/claude"
  }
}
```

All `claude-code` keys are optional:

- `model`: the model to start with (default: Claude Code's own default). `/model <id>` switches for the session; aliases (`opus`, `sonnet`, `haiku`) and full model ids both work.
- `models`: what `/model` completes (default: `opus`, `sonnet`, `haiku`).
- `executable`: the Claude Code CLI to run. Default: the SDK's bundled CLI when installed, else `claude` on PATH.

Authentication is Claude Code's own: `claude login`, or `ANTHROPIC_API_KEY` in the environment.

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

The bridge enforces every agent-mode restriction (see [Agent modes and presets](../../../docs/usage.md#agent-modes-and-presets)):

- **readOnly**: only `Read`, `Glob`, `Grep` and `Bash` exist. A `PreToolUse` guard sees every tool call: it rewrites Bash to run inside agent-sh's bubblewrap read-only sandbox (no bubblewrap → no Bash) and denies anything else.
- **terminalOnly**: no built-in tools; Claude answers from `<shell_events>` and the conversation.
- **systemPrompt**: appended to Claude Code's system prompt, or replacing it (`systemPromptMode: "replace"`).
- **jail**: each query's Claude Code process starts in agent-sh's jail around the project, so its tools, hooks and MCP servers run there too. `~/.claude` is shared (sessions, credentials, history), but its settings, `CLAUDE.md`, plugins, skills and the scripts your hooks and status line run are read-only, and `~/.claude.json` is a fresh copy at each start whose writes do not come back. In the jail Claude Code asks no permission (the jail is the boundary); with the web off it reaches only Anthropic's API, through agent-sh's proxy, and `WebSearch`/`WebFetch` are off. See [A whole agent in the jail](../../../docs/usage.md#a-whole-agent-in-the-jail).

Restricted runs load no user/project settings, plugins or MCP servers (`settingSources: []`, `strictMcpConfig`), so nothing can hand the model a tool outside that list. In every run Claude has `suggest_command` (an in-process MCP tool) to stage a command at your shell prompt.

## What works under claude-code

agent-sh's per-query context producers (e.g. `<shell_events>` from `shell-context`) are inlined into the prompt before each query, so claude-code sees the user's recent shell activity even though the SDK doesn't subscribe to agent-sh's shell bus directly.

The SDK's working directory is the agent's folder: the git root of the folder your shell was in when you opened the mode (or that folder itself outside git), fixed for as long as the mode is open — a later `cd` in the terminal doesn't move it — so claude-code's tools (Bash, Read, etc.) operate there. Opening the mode from another project starts a new Claude Code conversation in that project.

The session survives backend switches: switching to another backend and back resumes the same Claude Code conversation.

## What this bridge is

A protocol translator between the Claude Agent SDK's event stream and agent-sh's bus events. Claude Code uses its own built-in tools (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`); the bridge adds only `suggest_command` and the read-only/terminal-only restrictions above.
