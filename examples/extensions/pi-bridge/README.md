# pi-bridge

Runs [pi](https://github.com/earendil-works/pi-mono) (`@earendil-works/pi-coding-agent`) as an agent-sh backend. Pi brings its own configuration, models, tools, and extensions — agent-sh just provides the terminal.

Targets pi SDK **1.x** under the `@earendil-works` scope (the old `@mariozechner/pi-*` 0.66 packages still resolve but are deprecated).

## Install (NixOS)

The agent-sh flake builds this extension as a prebuilt store package:

```bash
nix build .#pi-bridge
```

The output is the complete extension tree — `package.json`, `index.ts`, and a fully-resolved `node_modules` — so it can be symlinked read-only into `~/.agent-sh/extensions/`: agent-sh's loader follows symlinked extension dirs and nothing installs at load time. On hosts managed with hjem:

```nix
".agent-sh/extensions/pi-bridge".source =
  "${inputs.agent-shf.packages.${pkgs.system}.pi-bridge}";
```

The Nix build pins pi through a standalone lock file. A daily CI job (`.github/workflows/update-bridges.yml`) runs `nix/update-bridges.sh`, which moves that lock to the newest pi release, writes the new `npmDepsHash`, builds `.#pi-bridge`, checks that the new SDK still exports everything the bridge imports, and commits the result once the bridge tests pass. So `nix flake update agent-shf` and a rebuild bring the newest pi. Run the script by hand only to test an update locally.

## Install (npm)

```bash
agent-sh install pi-bridge
```

This copies the bundled extension into `~/.agent-sh/extensions/pi-bridge` and runs `npm install`. To overwrite an existing install, pass `--force`. To uninstall, run `agent-sh uninstall pi-bridge`.

agent-sh keeps an installed pi-bridge on the newest pi release by itself: once a day it prepares the update in the background and switches to it on the next start (`agent-sh update pi-bridge` does it right away). See [Updating](../../../docs/usage.md#bridges).

## Configure

Set as default backend in `~/.agent-sh/settings.json`:

```json
{
  "defaultBackend": "pi"
}
```

Or switch at runtime:

```
> /backend pi
```

Pi reads its own settings from `~/.pi/agent/settings.json`. Configure API keys and model preferences there (or run `pi` directly to set up auth) — agent-sh does not override pi's configuration.

## What works under pi

These slash commands are routed to pi's SDK when pi is the active backend:

- `/model` — lists/switches pi's available models (`modelRuntime.getAvailable`, `session.setModel`)
- `/thinking` — sets pi's thinking level (`off/minimal/low/medium/high/xhigh/max`)
- `/compact` — runs `session.compact()` on pi's session
- `/context` — reports pi's token usage (`session.getContextUsage()`)

Submits while pi is still streaming queue via `session.followUp()`; `/reset` maps to `runtime.newSession()` with subscriptions rebound to the new session.

agent-sh's per-query context producers (e.g. `<shell_events>` from `shell-context`) are inlined into pi's prompt before each query, so pi sees the user's recent shell activity even though it doesn't subscribe to agent-sh's shell bus directly.

## In a jail

pi runs inside agent-sh's process, so for `j` (and `r`) the bridge starts it as a process of its own in agent-sh's jail instead: `pi --mode rpc`, from the same pi package. The conversation goes along: into the jail as a session file in a private folder, and back in-process when you leave `j`. In the jail:

- `~/.pi/agent` is shared, but `settings.json`, `trust.json`, `models.json`, `AGENTS.md`, `SYSTEM.md`, keybindings, extensions, skills, prompts and themes are read-only.
- With the web off, pi reaches its providers through agent-sh's proxy: the common providers' hosts and the https endpoints in its `models.json`. A model server on your machine (`http://127.0.0.1:…`) is not reachable from the jail.
- `r` is the same jail with the project read-only.
- `/model`, `/thinking`, `/compact`, `/context`, follow-ups and Esc's going back work as in-process; `suggest_command` and the mode's system prompt come from `rpc-extension.js`, which the bridge hands to pi. A dialog an extension of yours opens is answered "cancelled", since nobody can see it.

See [A whole agent in the jail](../../../docs/usage.md#a-whole-agent-in-the-jail). Terminal-only is not enforced on pi (its tools decide what runs), so those queries go to ash.

## What this bridge is

A protocol translator between pi's events and agent-sh's bus events. Pi's built-in tools (command execution, file ops, etc.) are used exactly as pi ships them. The bridge adds `suggest_command`, which stages a command at your prompt.
