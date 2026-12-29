<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img alt="agent-sh" src="assets/logo-light.svg" width="360">
  </picture>
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/agent-sh"><img alt="npm version" src="https://img.shields.io/npm/v/agent-sh.svg"></a>
  <a href="https://github.com/guanyilun/agent-sh/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/agent-sh.svg"></a>
</p>

A composable agent runtime — pair any frontend with any agent backend, over one shared extension layer.

## A shell with the agent one keystroke away

The frontend bundled with agent-sh: a normal shell on top of node-pty — your rc config, your aliases, vim and tmux all just work. But at the start of any line, type `>` and you're talking to an agent that already sees your cwd, your last command, and its output. Nothing to set up, no project to explain.

## A tour

Nine steps, with pictures. Every picture is a real agent-sh session (fish, the built-in `ash` agent, a small demo project); only the model's answers are scripted, so the pictures come out the same each time ([`scripts/tour-pictures.mjs`](scripts/tour-pictures.mjs) makes them).

### 1. Start it: your shell, as before

```bash
agent-sh
```

Your own shell starts, with your rc files, aliases and prompt. The banner is the only new thing: it lists the keys. Work as usual: `cd`, `vim`, `git`, tmux.

![agent-sh starts your shell and shows a banner with the keys](assets/tour/start.svg)

### 2. Ask: type `>` at the start of a line

A command failed. Type `>` and the prompt turns into the agent prompt, which names the agent and the model that will answer (`ash (local/qwen3-coder) ● ❯`). Ask in plain words: the agent already sees the command you ran and what it printed.

When the answer is a command, the agent does not run it: it waits in the prompt as `!command`. Read it, change it if you like, press Enter.

![git push fails; asked why, the agent explains and stages git remote add at the prompt](assets/tour/ask.svg)

**Esc** steps back one level at a time: it clears what you typed, then lists the conversation, then leaves the agent prompt. On the flat list, **Enter** goes back to the prompt you pick, with its text in the input to change and send again (the answers after it are forgotten). On `ash` the list is a tree — main, its prompts, each sidequest under the prompt it started from — and Enter opens a row's menu; [Sidequests](docs/usage.md#sidequests-ash) has it. A side asked with `/side` is a row in that tree too, marked `running` while it answers. On `ash`, `exit` and start again still begin a new conversation, but the earlier ones are saved to disk: **Esc** on an empty prompt where nothing is asked yet lists this folder's saved ones that this key started, and **Enter** resumes one; [Resuming a conversation](docs/usage.md#resuming-a-conversation-ash) has it. **Ctrl-C** stops an answer, and `exit` leaves agent-sh.

`>` and the other keys stay open after each answer, empty, until you leave: **Backspace** on the empty input, or **Ctrl-C** (while the agent works, Ctrl-C cancels the turn and the mode stays open). `?` is the other way round: it answers and closes, and you are back at your shell (step 8).

While an agent works you can type. Your text shows in the mode's own prompt line, pinned under the output with the spinner line above it, and it is a real line editor (**←/→**, **Home/End**, **Ctrl-A/Ctrl-E**, **Ctrl-U/K/W**, **Alt-B/F/D**; **Shift-Enter** breaks the line). **Enter** sends it: `ash` takes it into the running turn at its next step (it shows `1 queued` until then), while claude-code, pi and the ACP agents ask it as the next question of the same key when the turn ends. **Esc** clears it, **Ctrl-C** cancels the turn and text not sent goes back into the input. On `ash`, `/side <question>` asks on the side in a panel over the terminal while main keeps working — typed here it is not queued into main, and **Esc** on the empty line opens the last side panel again; [/side](docs/usage.md#side-ask-on-the-side-in-a-panel-ash) has it.

**Ctrl-O** changes how much of a turn is drawn, in this order: `normal` (as before: the thinking, the tool lines and a few lines of their output), `think` (the question, the agent's thinking text as it streams, and the answer: no tool lines, no tool output), `clean` (the question and the answer only), `focus` (while the agent works, only your question in a box whose frame keeps moving, and the prompt line under it; the turn is drawn in one piece when it ends) and `full` (nothing cut: the thinking text, each tool call's exact arguments under its line, every line of its output, whole diffs and every member of a batch, long lines wrapped instead). `/output clean` picks one and saves it as `outputMode`, and `/focus` toggles focus on its own; **Ctrl-T** still toggles just the thinking text. [Output modes](docs/usage.md#output-modes-how-much-of-a-turn-is-drawn) has the details.

### 3. ← picks the thinking level, the model, and the mode's switches

In the agent prompt, press **←**. The thinking level is highlighted, right of the model; **↑/↓** step through the backend's levels. The next **←** highlights the model, and each further **←** reaches the next switch to the left; **↑/↓** change that too:

![the picker: each press of the left arrow highlights the next switch](assets/tour/picker.svg)

| Switch | What ↑/↓ changes |
|---|---|
| `think:<level>` | the thinking level this key's queries use, from the backend's own levels (ash by default: `off`, `low`, `medium`, `high`, `xhigh`; a model's `reasoningLevels` or pi's own list may differ); shown on ash and pi, and only while the key's queries go to the active backend |
| model | the model, or a preset (backend + model) |
| `rw` → `r` → `j` → `t` | what the agent may do: `●` read-write, `○` read-only, `◐` only this project (jailed, step 6), `t` no tools, the terminal alone (step 8) |
| `h:on` ⇄ `h:off` | terminal history: on, the agent sees your recent commands; off, a fresh *folder agent* that sees none |

With the model highlighted, **type** to search: `deeps` lists every model whose name or provider contains it (the matched letters in white), picks the first, and **↑/↓** step through just those; **⌫** takes a letter back. **→** moves back, **←** past the leftmost switch opens that key's menu in `/settings` (its backend, model, system prompt, …), **Esc** undoes every change, and any other key keeps the picks and lets you type. What you keep here is saved to `settings.json` when the picker closes.

### 4. Enter: the mode at a glance

**Enter** in the picker prints the mode card: backend, model, thinking, access, history, and the instructions the agent gets. Nothing is sent.

![the mode card](assets/tour/card.svg)

### 5. `!command`: run it from the prompt

In the agent prompt, `!` runs the rest of the line in your shell, as if you had typed it there. A command the agent stages waits the same way, as `!command` in the mode's line. Press Enter and it runs in your shell.

When it is done the mode opens again by itself: the same key, an empty input, waiting. The agent is not asked anything, and the command's output reaches it with your next question.

With `!!command` the agent looks at the result: when the command is over it says what happened, and a next command waits as `!!command` in the line, if one makes sense.

Not sure which model is better for a task? `>>` asks two at once, side by side: type `>` on the empty `>` prompt, and pick the second model with ←. Both only read. See [the usage guide](docs/usage.md#-ask-two-models-side-by-side-ash).

### 6. Let it work, inside a jail

Switch access to `j` (← ← ← ↓ ↓, indicator `◐`) and the agent may change files in this project only. It works in a sandbox built from nothing: the system is read-only, your home's files are not there, `/tmp` is private, and nix is there, so a missing tool is one `nix run nixpkgs#…` away, without installing anything. A write outside the project is blocked, and you see it:

![in a jail: nix run nixpkgs#jq works, writing ~/.npmrc is blocked, the project's .npmrc is written](assets/tour/jail.svg)

With `j` picked, a `w` switch appears right of it: `w:on` reaches the internet (nothing on your machine), `w:off` only loopback, and nix still works. The jail holds every backend: on ash it holds the tools, while claude-code, pi and Vibe run whole inside it, their own settings read-only. What you run yourself (a staged command, `!command`) stays outside.

Linux with bubblewrap, at its best with Nix; see [Jailed mode](docs/usage.md#jailed-mode-the-agent-in-a-sandbox).

### 7. Bring another agent

`/backend claude-code` (or `pi`, `vibe`) swaps the agent behind `>`; the prompt, the keys and the shell context stay the same, and so do `r` and `j`: pi and vibe hold them by running whole in the jail. Where a backend cannot enforce what a key asks for (terminal-only on pi or vibe; `r` or `j` where no jail can be built), ash answers that query instead and the prompt names it; it is never run unrestricted. See [Bring your own agent](#bring-your-own-agent).

### 8. More keys, each in its own colour

`>` is one key of several. `?` comes built in: it explains what your terminal shows, from its text alone; it cannot open files or folders or run commands, only stage one at your prompt. More keys are set up with `/settings` (step 9), here a read-only `#` that may look around and stages commands; in `settings.json` it reads:

```json
"agentModes": {
  "#": { "label": "look", "readOnly": true }
}
```

Each key has its own colour: its sign, what you type after it, the box your question is sent in and the lines around the answer. A key can take another one: `/# color orange` (or `"color": "orange"` in its entry) paints everything it draws, its tool lines and the menus under its prompt included.

![three agent prompts: > in cyan, ? in yellow, # in magenta](assets/tour/keys.svg)

So the modes are told apart in the scrollback too: a `#` turn and a `?` turn after a `git diff`.

![after git diff: a magenta # turn writes a commit message from the diff, a yellow ? turn stages git commit for just that file](assets/tour/colours.svg)

`/theme` switches all the colours and remembers the choice: alone it toggles between `default` and `vibe`, `/theme vibe` picks one. Step 2 in `vibe`:

![the git push question of step 2 in the vibe theme](assets/tour/vibe.svg)

More in [Make it yours](#make-it-yours) and [Agent modes and presets](docs/usage.md#agent-modes-and-presets).

### 9. `/settings`: set it up from menus

`> /settings` lists what can be set from the prompt, each with its value now: `keys`, your `backend`, the `prompt` files and the `system-prompt` (both open in vim), the `theme`, the `output` mode, the `focus` animation and the `models` a provider fetches. Pick one, then a value: it is saved to `settings.json` and works at once, no restart.

`keys` lists every key with what it asks and may do, then `new` for the free ones. Pick a key, then a field (backend, model, access, history, color, prompt, label, remove), then a value. Here `new → @ → access → r` made `@` a read-only key, and the menu, opened again, lists it:

![/settings keys after @ was set up: the saved line, then each key and new for the free ones](assets/tour/settings.svg)

Every level can be typed too: `/settings keys ? backend claude-code`, `/settings keys @ model opus`, `/settings theme vibe`. The short commands stay: `/backend`, `/prompt`, `/system-prompt`, `/theme`, `/output`, `/focus`, `/models`. Each key also has a command of its own: `/?` switches into the `?` mode from any other, `/? access r` sets a field as `/settings keys ? access r` does, `/- claude-code` picks the key's backend, and `/# print` shows the key whole, its card and its `settings.json` entry. See [`/settings`](docs/usage.md#settings-set-it-up-from-menus).

### The keys at a glance

`agent-sh --help` prints this; `man agent-sh` explains every key:

```
The ← picker, in an agent mode with the cursor at the start of the input:
  ←         h:on  rw  ash (strata/swift)  [think:high] ↕ ● ❯   ↑↓  thinking level (when the backend has one)
  ← ←       h:on  rw  [ash (strata/swift)] ↕ ● ❯   ↑↓  model (or preset)
            on claude-code (rw or j), agent sits left of the model:  h:on  rw  [agent:none]  claude-code (opus) ↕ ● ❯   ↑↓  none → the agents
  ← ← ←     h:on  [rw]  ash (strata/swift) ↕ ● ❯   ↑↓  rw → r → j → t   read-only, jailed, terminal only
            in j, w comes first:  h:on  j  [w:on]  ash … ◐ ❯   ↑↓  the jail's web on ⇄ off
  ← ← ← ←   [h:on]  rw  ash (strata/swift) ↕ ● ❯   ↑↓  history on ⇄ off
  type  with the model or the agent highlighted: search (deeps → every deepseek)
  →  back to the right (past the model: back to typing)
  ⏎  show the mode card · Esc  undo every change · changes are saved to settings.json
```

### Make it yours

Add more activation characters with `/settings keys` or in `settings.json` (`agentModes`): a mode with `readOnly: true` that cannot modify files and stages proposed commands at your prompt instead, one with `terminalOnly: true` that answers from your terminal history alone (the built-in `?` is one), or one with its own system prompt. Each key has its own colour, and its whole turn wears it (step 8). A character can also be an alias of another mode (`"#": ">"`) or be pinned to a backend (`"-"` for claude-code). In any agent prompt, ← highlights the model it answers on, past the thinking level, and ↑/↓ switch it. List backend/model combinations in `agentPresets` (say claude-code opus, a local qwen, pi deepseek) and ↑/↓ picks which one answers. See [Agent modes and presets](docs/usage.md#agent-modes-and-presets).

**The agent behind `>` is swappable — the terminal stays the same.** Out of the box it's **`ash`**, agent-sh's own lightweight agent: it works with any OpenAI-compatible API and shares its tool surface with every extension you install. Already invested in another coding agent? The same `>` and the same shell-context wiring can host **pi**, **claude-code**, or **Mistral Vibe** instead through in-the-box bridges — bring your own backend, keep the workflow. The Quick Start below walks through both.

### Agent configuration, by example

A key is how a query runs: who answers (backend and model), what it may do (access: `rw`, `r`, `j`, `t`) and what it sees (your terminal history, or none). This `~/.agent-sh/settings.json` sets up five keys besides the built-in `?`:

```json
{
  "defaultBackend": "ash",
  "agentPresets": [
    { "label": "claude opus", "backend": "claude-code", "model": "opus" },
    { "label": "pi deepseek", "backend": "pi", "model": "deepseek-chat" }
  ],
  "jail": { "rw": ["~/.cargo/registry"] },
  "agentModes": {
    ">": { "jail": true },
    "-": { "label": "claude", "backend": "claude-code", "model": "opus", "jail": { "web": false } },
    "#": { "label": "look", "backend": "pi", "readOnly": true },
    "=": { "label": "review", "history": false, "readOnly": true,
           "systemPrompt": "Review the uncommitted changes (git diff) for bugs: file, line, why." },
    "+": { "label": "vm", "jail": { "web": false, "kvm": true } }
  }
}
```

| Key | What it is | How it works |
|---|---|---|
| `>` | the agent, always jailed (`◐`) | It answers on your backend (`defaultBackend`, or your last `/backend`); ↑/↓ on the model picks one of the presets instead. It changes files only in the git work tree around your directory, plus the `rw` folder of the `jail` section, which every jailed key gets. The web is on: the internet, nothing on your machine. |
| `-` | Claude Code, offline | Pinned to claude-code with opus, whatever your backend is; after a `-` query, `>` goes back to yours. Claude Code's whole process runs in the jail with the web off: it reaches Anthropic's API through agent-sh's proxy and nothing else (a note under the answer names what was refused), and its `~/.claude` settings, hooks and plugins are read-only in there. |
| `#` | pi, looking around | pi runs in a jail with the project read-only. When a fix needs a write, it stages the command at your prompt for you to read and run. Where no jail can be built (no bubblewrap), ash answers `#` instead. |
| `=` | a reviewer that sees only the folder | History off makes a *folder agent*: none of your commands reach it, it starts like a coding agent freshly opened in the agent's folder, read-only, and its own instructions go on top of the backend's. |
| `+` | VM tests | Jailed with the web off and `/dev/kvm`: `nix build .#checks.<system>.<name>` and `nixos-rebuild build-vm` work, since the nix daemon downloads what is missing from outside; the guests have no network. |
| `?` | built in | Explains what your terminal shows, from its text alone. |

The same keys can be set up without editing the file: `/settings keys - backend claude-code`, `/settings keys - access j`, `/settings keys - web off`, `/settings keys # access r`. In any key, ← steps to the access switch (three ← when the thinking level shows, `← ← ←`; two when it does not) and ↑/↓ change it, and the pick is saved to `settings.json`; Enter in the picker prints the key's card: backend, model, thinking, access, what the jail reaches, and the instructions the agent gets. More options in [Agent modes and presets](docs/usage.md#agent-modes-and-presets) and [Jailed mode](docs/usage.md#jailed-mode-the-agent-in-a-sandbox).

## Quick Start

**This sets up the agent-sh shell** — the frontend bundled in the `agent-sh` package. (For the other frontends, install [ashi](examples/extensions/ashi/) or [asHub](https://github.com/firslov/asHub) instead.)

### Installation

Install from npm:

```bash
npm install -g agent-sh
```

Re-run the same command to update. Patch releases ship frequently; `npm update -g agent-sh` works too.

For unreleased changes on `main`, clone and link locally — this avoids `npm install -g github:...`, which builds on your machine and requires a working TypeScript toolchain:

```bash
git clone https://github.com/guanyilun/agent-sh.git
cd agent-sh
npm install        # installs devDependencies (typescript, etc.)
npm run build      # produces dist/
npm link           # exposes `agent-sh` globally
```

Requires Node.js 22+. Supports **bash**, **zsh**, and **fish**; other shells (nushell, etc.) are not yet wired up.

**Windows:** the interactive shell layer is bash/zsh/fish-only. Run agent-sh inside **WSL** for the full experience. Native Windows (cmd.exe / PowerShell) is not supported as the host shell, though headless / library / ACP-bridge usage may work — file an issue if you hit a gap.

Tip — add a shell alias:

```bash
alias ash="agent-sh"
```

Once installed, pick a backend below.

### Option A: Use the built-in agent (ash) — recommended

`ash` is agent-sh's own lightweight agent, and the path most users should start with: it shares its tool surface with the rest of the system, so extensions you install (new tools, content transforms, slash commands, themes) compose with it directly. It works with any OpenAI-compatible API — pick one of the zero-config paths below, no settings file needed. The built-in providers (openrouter, openai, deepseek, ollama, zai-coding-plan, opencode — plus openai-compatible when `OPENAI_BASE_URL` is set, and `codex` once you `/codex-login` with a ChatGPT subscription) register on startup; ash activates the first one with a usable key.

**Quickest path** — store a key once via the auth subcommand:

```bash
agent-sh auth login          # picks a provider interactively
agent-sh                     # launches with the saved key
```

Keys are written to `~/.agent-sh/keys.json` (chmod 0600). The first of `settings.json` → `keys.json` → env var that has a key wins, so a stored key is used even when the env var is set too. `auth login` also accepts any provider you declare under `providers` in `settings.json` — useful for custom OpenAI-compatible endpoints where the URL is committable but the key shouldn't be.

Or export the env var directly:

**Hosted models via OpenRouter** (300+ models, one key):

```bash
export OPENROUTER_API_KEY=sk-or-...
agent-sh
```

**OpenAI:**

```bash
export OPENAI_API_KEY=sk-...
agent-sh
```

**DeepSeek:**

```bash
export DEEPSEEK_API_KEY=sk-...
agent-sh
```

**Local models** (Ollama, llama.cpp server, LM Studio, vLLM — anything OpenAI-compatible):

```bash
export OPENAI_BASE_URL=http://localhost:11434/v1    # point at your server
agent-sh
```

Set `OPENAI_API_KEY` too if your server requires auth.

Once running, switch models at any time with `/model` (opens a menu) or `/model <name>` (tab-completes); the selection persists across sessions.

For richer configuration (multiple providers, extensions), run `agent-sh init` to scaffold `~/.agent-sh/settings.json` with copy-pasteable examples. See the [Usage Guide](docs/usage.md) for the full list of supported providers.

`ash` is designed to be extended. Extensions can add tools, content transforms (e.g. render LaTeX or Mermaid), themes, slash commands, or new input modes — see [Extensions](docs/extensions.md) for the full surface.

### Option B: Bring your own coding agent

If you already use pi or claude-code, agent-sh can host it as the backend instead — see [Bring your own agent](#bring-your-own-agent) just below for the full setup and the trade-offs.

## Bring your own agent

The built-in agent (`ash`) is the default, but agent-sh can host a different coding agent as its backend — same terminal, same `>` entry point, same shell-context wiring. Three bridges ship in the box:

- **[pi-bridge](examples/extensions/pi-bridge/)** — runs the [pi](https://github.com/earendil-works/pi-mono) you have installed as a process of its own (`pi --mode rpc`). Pi brings its own models, tools, settings, auth and extensions (`~/.pi/agent`).

  ```bash
  agent-sh install pi-bridge
  agent-sh --backend pi
  ```

- **[claude-code-bridge](examples/extensions/claude-code-bridge/)** — runs the `claude` you have installed (Claude Code), one process per query, in stream-json over its stdin and stdout. Uses claude-code's own `Read`/`Edit`/`Write`/`Bash`/`Glob`/`Grep` tools; no npm dependencies.

  ```bash
  agent-sh install claude-code-bridge
  agent-sh --backend claude-code
  ```

- **[acp-bridge](examples/extensions/acp-bridge/)** — runs any [ACP](https://agentclientprotocol.com) agent as a backend: [Mistral Vibe](https://github.com/mistralai/mistral-vibe) (`vibe-acp`, picked up from PATH) or others you list in settings. Uses the agent's own tools, models and login.

  ```bash
  agent-sh install acp-bridge
  agent-sh --backend vibe
  ```

All bridges receive agent-sh's per-query shell context (`<shell_events>`) and work in the agent's folder: the git root of the folder your shell was in when you opened the mode, or that folder outside git. Asked from another folder, a backend starts a new conversation there. Switching at runtime with `/backend <name>` persists the choice across sessions automatically; the `--backend` flag above is per-session only.

**Caveat:** pi, claude-code and the ACP agents each manage their own tool surfaces, so agent-sh extensions that register tools (or skills, instructions, etc.) for the built-in `ash` agent generally won't be visible to a hosted backend. Frontend extensions (themes, content transforms, slash commands, the TUI renderer) keep working — only the agent-side capabilities differ. Use the bridges when you want that agent's toolset; stay on `ash` when you want agent-sh's extension ecosystem.

## Same runtime, other frontends

The shell is just one frontend. Because the frontend is itself an extension on the bus, the same runtime — same agent backends, tools, providers, and `~/.agent-sh/settings.json` — drives completely different apps.

### ashi — a standalone coding agent

[**`@guanyilun/ashi`**](examples/extensions/ashi/) is the same `ash` agent in a chat-style TUI, with no shell underneath — just the agent. Installed separately, it reuses agent-sh's backend, tools, slash commands, providers, and skills, and adds session history, in-session branching, and LLM-driven compaction.

```bash
npm install -g @guanyilun/ashi
ashi
```

ashi makes the runtime's **decoupled rendering** concrete: the frontend is itself an extension, and even *how* it draws tool calls and results is a swappable render extension. Same agent backend, same conversation — load a different render extension and the whole TUI restyles, no code changes:

| pi-style rendering | claude-code-style rendering |
|---|---|
| ![ashi rendering tool calls pi-style](assets/ashi-pi-style.png) | ![ashi rendering tool calls claude-code-style](assets/ashi-claude-code-style.png) |

### asHub — a GUI coding agent

[**firslov/asHub**](https://github.com/firslov/asHub) is a third-party cross-platform desktop app (Electron) built on the agent-sh runtime: a multi-session sidebar, persistence across restarts, and a live-streaming interface with Markdown, syntax-highlighted code, diffs, and tool-call rendering. macOS / Windows / Linux.

It pushes the same decoupling one step further — the frontend isn't a terminal at all, but a full desktop GUI on the same runtime, backends, and tools:

![asHub desktop GUI](assets/ashub.png)

## How it works

At agent-sh's center is a pure kernel — a typed event bus, a named-handler registry, and an extension loader — that knows nothing about terminals, LLMs, shells, or rendering. Everything else plugs into it: the agent backend, its tools, provider management, and the frontend that drives it.

The frontend and the agent backend are both just components on the bus, so you **mix and match** them freely — wire several frontends to one backend, or keep one frontend and swap the backend underneath — all sharing the **same extension layer** of tools, content transforms, slash commands, and themes. The shell swapping `ash` for a bridged agent, and ashi/asHub putting a different UI on the same backend, are the same idea seen from two directions. `import { createCore } from "agent-sh"` gives you the headless kernel; load the pieces you want and wire your own I/O.

For the kernel design in full — the bus, handlers, the compositor, and the shell ↔ agent boundary — see [Architecture](docs/architecture.md). To embed the runtime in your own frontend, see the [Library Guide](docs/library.md).

## Documentation

Start with **Usage** to get running, then **Architecture** for the mental model.

1. [Usage Guide](docs/usage.md) — install, run, configure providers and models
2. [Architecture](docs/architecture.md) — pure kernel + extensions, the shell ↔ agent boundary
3. [The Built-in Agent: ash](docs/agent.md) — query flow, tools, system prompt, model switching
4. [Context Management](docs/context-management.md) — shell-output spill, three-tier conversation compaction, recall APIs
5. [Extensions](docs/extensions.md) — event bus, content transforms, custom agent backends, theming
6. [TUI Composition](docs/tui-composition.md) — compositor, render surfaces, stream routing
7. [Library Usage](docs/library.md) — embedding agent-sh in your own apps
8. [Troubleshooting](docs/troubleshooting.md) — common errors and debug mode

## Development

```bash
git clone https://github.com/guanyilun/agent-sh.git
cd agent-sh
npm install
npm run build
npm start
```

## License

MIT
