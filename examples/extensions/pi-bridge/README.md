# pi-bridge

Runs [pi](https://github.com/earendil-works/pi-mono) as an agent-sh backend. The bridge starts the `pi` program you have installed as a process of its own (`pi --mode rpc`) and speaks pi's RPC protocol over its stdin and stdout. Pi brings its own configuration, models, tools, and extensions — agent-sh just provides the terminal.

## Install (npm)

```bash
agent-sh install pi-bridge
```

This copies the bundled extension into `~/.agent-sh/extensions/pi-bridge`; it has no npm dependencies, so nothing is installed. An older copy from before the bridge ran `pi` as a process of its own stays as it is: replace it with `agent-sh install pi-bridge --force`. `agent-sh uninstall pi-bridge` removes it.

It runs the `pi` on your PATH, or the one `pi.executable` names (below), so install pi itself: `npm install -g @earendil-works/pi-coding-agent`. Pi's updates come with your pi — agent-sh does not update this bridge.

## Install (NixOS)

The agent-sh flake builds this extension as a store package, like `.#acp-bridge` a plain copy:

```bash
nix build .#pi-bridge
```

The output is the complete extension tree — `package.json`, `index.ts`, `rpc-extension.js` — so it can be symlinked read-only into `~/.agent-sh/extensions/`: agent-sh's loader follows symlinked extension dirs and nothing installs at load time. On hosts managed with hjem:

```nix
".agent-sh/extensions/pi-bridge".source =
  "${inputs.agent-shf.packages.${pkgs.system}.pi-bridge}";
```

A link to an older store path keeps that copy: after `nix flake update agent-shf`, link the new package again. The pi itself comes from your system (whatever package or profile puts `pi` on PATH), not from this package.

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

It is the pi you have installed: its settings in `~/.pi/agent` (`settings.json`, `models.json`, auth, extensions, skills, prompts) are read as they are — agent-sh does not override pi's configuration. When pi is not on agent-sh's PATH, name it:

```json
{
  "pi": { "executable": "/run/current-system/sw/bin/pi" }
}
```

The bridge adds one extension of its own, `rpc-extension.js`: it gives pi the mode's system prompt and the `suggest_command` tool.

## Which folder, which conversation

pi runs in the agent's folder: the git root of the folder your shell was in when you opened the mode, or that folder itself outside git. It stays there while the mode is open, also after `!cd`.

Another folder is another conversation: a query from there starts a new pi process in it, and agent-sh says `(new conversation in ~/path)`. Asked from the same folder, the conversation goes on, also after closing and reopening the mode: the bridge carries pi's session file across jail restarts (`j`, `r` and back), in the same folder. Another backend answering in between does not end it either: pi's process stops, its session folder stays until agent-sh exits, and back in the same folder pi starts on the session file it left.

## What works under pi

These slash commands are routed to pi when pi is the active backend:

- `/model` — lists and switches pi's models
- `/thinking` — sets pi's thinking level (`off/minimal/low/medium/high/xhigh/max`)
- `/compact` — runs pi's own session compaction
- `/context` — reports pi's token usage

Submits while pi is still answering queue as pi's follow-ups. Esc on an empty prompt lists your prompts of this conversation in pi's session tree; picking one forks the session just before it, as pi's own `/fork` does.

agent-sh's per-query context (`<cwd>`, `<shell_cwd>` and `<shell_events>` from `shell-context`) is inlined into pi's prompt before each query, so pi sees your recent shell activity even though it does not subscribe to agent-sh's shell bus.

## In a jail

`j` (and `r`) runs the same pi in agent-sh's jail: the bridge starts `pi --mode rpc` with its whole process inside. A change of jail restarts pi in the same folder with the conversation carried over (`(pi: starting in a jail)`). In the jail:

- `~/.pi/agent` is shared, but `settings.json`, `trust.json`, `models.json`, `AGENTS.md`, `SYSTEM.md`, keybindings, extensions, skills, prompts and themes are read-only.
- With the web off, pi reaches its providers through agent-sh's proxy: the common providers' hosts and the https endpoints in its `models.json`. A model server on your machine (`http://127.0.0.1:…`) is not reachable from the jail.
- `r` is the same jail with the project read-only.
- `/model`, `/thinking`, `/compact`, `/context`, follow-ups and Esc's going back work as outside; `suggest_command` and the mode's system prompt come from `rpc-extension.js`. A dialog an extension of yours opens is answered "cancelled", since nobody can see it.

See [A whole agent in the jail](../../../docs/usage.md#a-whole-agent-in-the-jail). Terminal-only is not enforced on pi (its tools decide what runs), so those queries go to ash.

## What this bridge is

A protocol translator between pi's RPC events and agent-sh's bus events. Pi's built-in tools (command execution, file ops, etc.) are used exactly as pi ships them. The bridge adds `suggest_command`, which stages a command at your prompt.
