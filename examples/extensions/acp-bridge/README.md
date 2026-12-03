# acp-bridge

Runs agents that speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) as agent-sh backends: [Mistral Vibe](https://github.com/mistralai/mistral-vibe) (`vibe-acp`), and any other ACP agent.

agent-sh is the ACP *client* here: it starts the agent's command and talks to it over stdin/stdout (JSON-RPC 2.0, ACP version 1). [ash-acp-bridge](../ash-acp-bridge/) is the opposite direction: agent-sh as an ACP agent for editors.

```
one@host ~/project> -
vibe (devstral-medium) ● ❯ why does the build fail?
```

## Install (NixOS)

The agent-sh flake builds this extension as a store package:

```bash
nix build .#acp-bridge
```

On hosts managed with hjem:

```nix
".agent-sh/extensions/acp-bridge".source =
  "${inputs.agent-shf.packages.${pkgs.system}.acp-bridge}";
```

The bridge has no npm dependencies, so there is nothing to update in it; the agent itself comes from your system, e.g. `pkgs.mistral-vibe` for `vibe-acp`.

## Install (npm)

```bash
agent-sh install acp-bridge
```

This copies the bridge into `~/.agent-sh/extensions/acp-bridge`. It has no SDK, so the daily bridge update leaves it alone; after updating agent-sh, `agent-sh install acp-bridge --force` brings the new bridge code.

## Configure

Without settings, the bridge registers `vibe` when `vibe-acp` is on PATH. Use it as the default backend, or switch at runtime with `/backend vibe`:

```json
{
  "defaultBackend": "vibe",
  "acp": {
    "agents": {
      "vibe":   { "command": ["vibe-acp"] },
      "gemini": { "command": ["gemini", "--experimental-acp"], "env": { "GEMINI_API_KEY": "…" } }
    }
  }
}
```

Each key under `agents` becomes a backend of that name. `command` is the program and its arguments; `env` adds environment variables. An empty `"agents": {}` registers none.

Logging in is the agent's own business: run `vibe` once (or set `MISTRAL_API_KEY`). When an agent asks for a login, agent-sh says so instead of starting a conversation.

## What works

- **Answers, thinking and tool calls** stream like on any backend. The agent uses its own tools; their permission requests are allowed once each, as agent-sh's other backends run their tools without asking. The agent's own approval settings still apply.
- **Models**: the ones the agent lists for its session (ACP `models`, or a `model` config option). Switch with `/model` or ← ↑↓ in the agent prompt.
- **Your shell history** reaches the agent with each query (`<shell_events>`), like on every backend. `!command` and `f:interactive` follow-ups work too.
- **Sessions**: one per activation, opened in the shell's directory. ACP cannot move a session, so after a `cd` the next query starts a new one there; your recent commands come along. Ctrl-C sends `session/cancel`.
- **A crashing agent** does not take agent-sh down: you see why (with the end of its stderr), and the next query starts it again.

## What does not

agent-sh cannot enforce these on an ACP agent, so modes that need them are refused on these backends, never run unrestricted:

- **readOnly**, **terminalOnly** and **jail**: the agent's own tools decide what runs. To confine an ACP agent, run it whole inside a jail wrapper: the `command` can be one, as long as it runs the ACP server (`vibe-acp`), not the interactive program. See [Other backends in a jail](../../../docs/usage.md#other-backends-in-a-jail).
- **systemPrompt**: ACP has no channel for system prompts. Modes without one (the terminal helper persona is only added where the backend takes it) work as usual.
- **suggest_command**: the agent has no tool to stage a command at your prompt. Ask it for the command and type `!command`.

## Vibe on NixOS: `ImportError: cannot import name 'AcpMcpServer'`

`vibe-acp` from nixpkgs (mistral-vibe 3.1.5) fails at start because nixpkgs builds it against `agent-client-protocol` 0.10.1, an older Python ACP library than Vibe's code needs. agent-sh shows this error when it starts the agent. Until nixpkgs updates the library, override it in an overlay with a release that has `AcpMcpServer`, or run Vibe from its own release (`uv tool install mistral-vibe`) and point `command` at that `vibe-acp`.
