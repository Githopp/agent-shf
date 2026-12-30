# Usage Guide

## Running agent-sh

The simplest way to run agent-sh — just provide an API key:

```bash
# DeepSeek is a built-in provider — set the key and go (defaults to deepseek-v4-flash)
DEEPSEEK_API_KEY="your-key" agent-sh

# Any OpenAI-compatible endpoint via CLI flags (e.g. a local Ollama server)
agent-sh --api-key "your-key" --base-url http://localhost:11434/v1 --model gemma4

# Using npx
DEEPSEEK_API_KEY="your-key" npx agent-sh --model deepseek-v4-flash
```

Environment variables `OPENAI_API_KEY` and `OPENAI_BASE_URL` are supported as alternatives to CLI flags.

### Other Options

```bash
# Use a different shell
agent-sh --shell /bin/zsh

# Launch a non-default agent backend (per-session override; doesn't touch settings)
agent-sh --backend pi

# Development mode (no build step)
npm run dev

# Debug mode
DEBUG=1 DEEPSEEK_API_KEY="$KEY" agent-sh
```

### Run files

`agent-sh run <file> [args...]` runs a workflow file, in TypeScript, JavaScript or Python (see the subagents extension's `WORKFLOWS.md`), directly: no shell, no TUI, and no main-agent turn, just the file's script. Progress goes to stderr, the result to stdout. Exit codes: 0 done, 1 the workflow failed or hit its deadline, 2 the run refused to start (including bad arguments), 130 interrupted.

- `--resume [run id]` continues a failed or interrupted run (this file's latest, without an id), reusing finished subagent results. With no arguments it repeats the earlier run's.
- `--help` lists the file's own arguments (`export const args`), which it takes as `--flags`.
- `--dry-run` walks the script with placeholder answers and no model calls (no API key needed), printing each call.
- agent-sh's own options (`--model`, `--provider`, `-e`) work as usual; put the file's arguments after `--` if a name clashes.

The file can declare the setup it needs, so one file describes the whole run:

```ts
export const config = {
  agents: "./agents",            // extra agent definitions, relative to this file
  concurrency: 6, maxRuns: 200, maxIterations: 60,
  budgetTokens: 5_000_000,       // cap on subagent tokens
  hours: 3,                      // the run stops at this deadline
};

export default async ({ run, all, args, log, budget }) => { /* ... */ };
```

`model`, `provider` and `hours` are read by `agent-sh run` itself and the rest by the subagents extension; other extensions can add sections of their own, such as `sandbox` from the [sandbox extension](../examples/extensions/sandbox/README.md), which limits what agents may write and read and restarts the run inside an OS sandbox. The run fails closed: a key that nothing handles (a misspelled limit, or a section whose extension isn't loaded), or a requirement an extension can't meet, stops the run before any model call.

### Headless mode

`-p` runs one prompt without the shell or TUI, prints the reply to stdout, and exits (1 on an agent error). Piped stdin is appended to the prompt; pass `--no-stdin` when stdin is piped but not meant for the agent (e.g. under a supervisor that keeps it open). Use `--print=<text>` for a prompt that starts with `-`. A reader that closes the pipe early (`| head`) ends the run cleanly. If an extension still has background work when the turn ends (e.g. a background subagent), `-p` waits for it, including any turn its result starts, and `done.response` is the last turn's reply. Tool calls are listed on stderr, so stdout stays clean for piping. Tools run without confirmation.

```bash
agent-sh -p "summarize the README"
git diff | agent-sh -p "review this diff"
agent-sh -p "list the tests" --output json   # one JSON event per line
```

`--output json` emits `text`, `thinking`, `tool_start` (`name`, `args`), `tool_output` (streamed `chunk`), `tool_end` (`exitCode`, `output`), `usage`, `notice`, `error`, and a final `done` event (`exitCode`, `response`). Extensions load as usual (`-e` works); ones that need the shell are skipped.

### Subcommands

```bash
agent-sh init                   # scaffold ~/.agent-sh/ (settings.json + settings.example.json, extensions/ dir)
agent-sh install <name>         # install a bundled extension (e.g. agent-sh install pi-bridge)
agent-sh install ./path/to/ext  # install from a local path
agent-sh uninstall <name>       # remove an installed extension
agent-sh list                   # show extensions discovered from ~/.agent-sh/extensions/ and settings.json
agent-sh auth login [provider]  # store an API key; provider list is discovered from built-ins, settings.json, and any extension that calls ctx.agent.providers.register
agent-sh auth logout <provider> # remove a stored key
agent-sh auth list              # show configured providers and their key source ("(no auth required)" for local-daemon providers registered with noAuth: true)
agent-sh exit                   # from inside a session: leave it (same as typing exit or Ctrl-D)
```

`man agent-sh` summarizes keys, modes and presets (Nix and global npm installs).

Keys stored via `auth` live in `~/.agent-sh/keys.json` (chmod 0600). Resolution order when launching is `settings.json` → `keys.json` → env var, so explicit configuration always wins over the auth store.

Any provider you declare under `providers` in `settings.json` is also accepted by `auth login <id>`. This lets you keep custom endpoints in version control (id, baseURL, model list) while the key stays in `keys.json` out of the committable file:

```json
{
  "providers": {
    "my-llama": {
      "baseURL": "http://localhost:8000/v1",
      "defaultModel": "gemma4",
      "models": ["gemma4"]
    }
  }
}
```

```bash
agent-sh auth login my-llama   # prompts for the key, saves to keys.json
```

`auth login <id>` also accepts ids it doesn't recognize (with a warning). This lets extensions that register their own provider at runtime tell users to run `agent-sh auth login <their-id>` — the key sits in `keys.json` until the extension loads and claims it. Such entries appear in `auth list` tagged `unattached`.

`install` accepts a bundled-extension name (see `agent-sh install` with no argument for the list), a `file:`/`./`/absolute path, or — once implemented — `npm:<pkg>` and `github:<user>/<repo>` specs.

## Updating

To pick up the latest changes, re-run the install command — npm replaces the global install in place. No uninstall step needed.

### Bridges

The bundled bridges have no npm dependencies: each runs the agent program you have installed, as a process of its own — `claude` for `claude-code-bridge`, `pi` for `pi-bridge`, `vibe-acp` (or another ACP agent) for `acp-bridge`. A new Claude Code, pi or Vibe comes with that program's own update, and there is nothing for agent-sh to update inside a bridge.

`agent-sh install <bridge>` only copies the bridge. After upgrading agent-sh, replace an installed copy with the new bridge code using `agent-sh install <bridge> --force`. A copy from before the bridges ran the installed programs (with a `node_modules` holding an SDK, or a link into `~/.agent-sh/bridges/`, where agent-sh's former background updater kept its versions) keeps working as it was until you do; the reinstall also removes those kept versions.

**Nix:** the agent-shf flake's bridge packages (`.#claude-code-bridge`, `.#pi-bridge`, `.#acp-bridge`) are plain copies. `nix flake update agent-shf` and a rebuild bring new bridge code; the agents themselves come from your system (`pkgs.claude-code` and the like), updated with it.

```bash
npm install -g agent-sh@latest             # latest npm release (recommended)
```

For unreleased changes on `main`, use the clone-and-link flow from the [Quick Start](../README.md#quick-start) — `npm install -g github:...` builds on your machine and can fail if the TypeScript toolchain doesn't extract cleanly.

## Provider Examples

agent-sh works with any OpenAI-compatible API. Here are common configurations:

### DeepSeek

```bash
export DEEPSEEK_API_KEY="sk-..."
agent-sh   # defaults to deepseek-v4-flash
```

### OpenAI

```bash
export OPENAI_API_KEY="sk-..."
agent-sh --model gpt-5.4
# or: agent-sh --model gpt-5.4-mini
```

### Ollama (Local)

```bash
# No API key needed — Ollama doesn't require authentication
agent-sh --api-key dummy --base-url http://localhost:11434/v1 --model gemma4
```

### ChatGPT (Codex subscription)

```
/codex-login      # sign in with your ChatGPT account in the browser
/model gpt-5.5
```

Built in, no API key needed: requests go through your ChatGPT plan's Codex limits. Set `"defaultProvider": "codex"` to make it the default. See [codex-provider](../src/agent/extensions/codex-provider/README.md) for how it works and its settings.

### OpenRouter

```bash
agent-sh --api-key "$OPENROUTER_KEY" \
  --base-url https://openrouter.ai/api/v1 \
  --model deepseek/deepseek-v4-flash
```

### Together AI

```bash
agent-sh --api-key "$TOGETHER_KEY" \
  --base-url https://api.together.xyz/v1 \
  --model deepseek-ai/DeepSeek-V3
```

### Groq

```bash
agent-sh --api-key "$GROQ_KEY" \
  --base-url https://api.groq.com/openai/v1 \
  --model deepseek-r1-distill-llama-70b
```

### LM Studio

```bash
agent-sh --api-key dummy \
  --base-url http://localhost:1234/v1 \
  --model mimo
```

### vLLM

```bash
agent-sh --api-key dummy \
  --base-url http://localhost:8000/v1 \
  --model deepseek-v4-flash
```

## Using agent-sh as Your Default Shell

Add to the end of your `~/.zshrc` or `~/.bashrc`:

```bash
if [[ -z "$AGENT_SH" && $- == *i* && -t 0 ]]; then
  exec agent-sh   # uses DEEPSEEK_API_KEY from your env (deepseek-v4-flash)
fi
```

The `AGENT_SH` guard prevents infinite recursion. The checks ensure it only launches for interactive terminal sessions.

Use `exec agent-sh --silent` to start without the banner. `--silent` also ends a
start inside a running session without a message (exit status 1). That does not
replace the guard: with `exec` the inner shell would end too, and without `exec`
each inner shell would still pay for a node start (about 0.2 s) just to be refused.

## Configuration

agent-sh stores settings and query history in `~/.agent-sh/`. Configure via `~/.agent-sh/settings.json` — all fields are optional with sensible defaults.

### Provider Profiles

Instead of passing `--api-key` and `--base-url` every time, define named providers in settings.json:

```json
{
  "defaultProvider": "deepseek",
  "providers": {
    "deepseek": {
      "apiKey": "$DEEPSEEK_API_KEY",
      "defaultModel": "deepseek-v4-flash",
      "models": ["deepseek-v4-flash", "deepseek-v4-pro"]
    },
    "ollama": {
      "apiKey": "not-needed",
      "baseURL": "http://localhost:11434/v1",
      "defaultModel": "gemma4",
      "models": [
        "mimo",
        { "id": "gemma4", "contextWindow": 128000, "modalities": ["text", "image"] }
      ]
    },
    "openrouter": {
      "apiKey": "$OPENROUTER_KEY",
      "baseURL": "https://openrouter.ai/api/v1",
      "defaultModel": "deepseek/deepseek-v4-flash",
      "models": [
        { "id": "deepseek/deepseek-v4-flash", "contextWindow": 1000000, "reasoning": true },
        { "id": "deepseek/deepseek-v4-pro",   "contextWindow": 1048576, "reasoning": true }
      ]
    }
  }
}
```

Then just run:

```bash
agent-sh                          # uses defaultProvider (deepseek)
agent-sh --provider ollama        # use a specific provider
agent-sh --provider ollama --model gemma4  # override the default model
```

The `apiKey` field supports `$ENV_VAR` and `${ENV_VAR}` syntax — variables are expanded at runtime, so you don't store secrets in the file. A value starting with `!` is a command whose output is the key, run once per start with `/bin/sh` (as in pi's `models.json`): `"apiKey": "!pass show mistral"`, or `"!jq -r .mistral.key ~/.pi/agent/auth.json"` to share pi's stored key. A failing command leaves the provider without a key and prints the command (never its output).

### Declaring model capabilities

Entries in a provider's `models` list can be plain strings (just the id) or objects that declare what the model can do. agent-sh uses these to size its context budget, cap output, route reasoning, and enable image input. Every field except `id` is optional.

```json
"models": [
  "deepseek-v4-flash",
  {
    "id": "gemma4",
    "contextWindow": 128000,
    "maxTokens": 8192,
    "modalities": ["text", "image"]
  },
  { "id": "mimo",            "reasoning": true },
  { "id": "deepseek-v4-pro", "contextWindow": 1000000, "reasoning": true, "echoReasoning": true }
]
```

| Field | Type | Default | Effect |
|---|---|---|---|
| `id` | `string` | — | Model identifier sent to the API (required). |
| `contextWindow` | `number` | provider-level `contextWindow`, else `60000` | Total token budget. Drives the `/context` display and the `autoCompactThreshold` auto-compaction trigger. |
| `maxTokens` | `number` | 40% of this model's `contextWindow` capped at `65536`, else `65536` | Max output (completion) tokens requested per turn. |
| `reasoning` | `boolean` | `false` | Marks the model as thinking-capable, so `/thinking` levels apply to it. |
| `modalities` | `("text" \| "image")[]` | `["text"]` | Input modalities. Include `"image"` to let the agent read image files (PNG/JPEG/GIF/WebP) with `read_file`; without it, attached images are dropped before the request. |
| `reasoningLevels` | `string[]` | provider-level `reasoningLevels`, else `off, low, medium, high, xhigh` | Thinking levels the model accepts, from `off, minimal, low, medium, high, xhigh, max`. `/thinking` offers only these, other choices map to the nearest, and declared levels are sent as is (no `xhigh` → `high` fallback). |
| `echoReasoning` | `boolean` | `false` | Echo `reasoning_content` back on assistant turns. Required by DeepSeek's reasoner; leave off otherwise (leaky proxies may forward it to the model as malformed input). |

A plain-string entry inherits the provider-level values and the defaults above. These provider-level fields apply to every model unless a per-model entry overrides them:

| Provider field | Effect |
|---|---|
| `contextWindow` | Fallback context window for models that don't declare their own. |
| `reasoningLevels` | Thinking levels for every model of this provider, e.g. `["off", "low", "medium", "high", "xhigh"]` for a gateway that accepts `xhigh`. |
| `reasoningShape` | Borrow another registered provider's reasoning-request shape by id (e.g. `"openrouter"`). Defaults to the OpenAI-compatible shape. |
| `echoReasoningPatterns` | Case-insensitive regex sources matched against model ids; a match defaults that model to `echoReasoning: true` (a per-model `echoReasoning` still wins). |

If neither level declares a `contextWindow`, agent-sh falls back to a conservative 60k-token budget. Override that fallback globally with the `AGENT_SH_DEFAULT_CONTEXT_WINDOW` environment variable (a positive integer; ignored otherwise).

### Fetching the model list from the API

With `"fetchModels": true` a provider asks its API which models it has
(`GET <baseURL>/models`) at every start, in the background, and what each one
can do: its context window, whether it takes images, and its thinking levels
(Mistral's `reasoning_efforts`, where `none` is `off`). The list is kept in
`~/.agent-sh/cache/models/<provider>.json`, so the next start has it at once
and a start without the API still has the last one.

A fetched model starts **disabled**: the model picker (← then ↑/↓), `/model`
and the keys offer only the models the provider's `models` list names (or its
`defaultModel` when there is no list). Naming a model enables it; a plain id
is enough, since the API says the rest. An object entry still wins over what
the API says, field by field.

```json
"mistral": {
  "baseURL": "https://api.mistral.ai/v1",
  "apiKey": "!jq -r .mistral.key ~/.pi/agent/auth.json",
  "fetchModels": true,
  "defaultModel": "deepseek-v4-1-flash-1017",
  "models": ["deepseek-v4-1-flash-1017", "mistral-5-nano", "mistral-5-flash"]
}
```

Only chat models that can call tools are listed, without the ones that have
a deprecation date. A model the API serves under several ids (Mistral lists
`mistral-large-latest` and `mistral-large-4-0` as entries of their own) is one
entry under its main id; `models` may name it by any of them. A server that
says nothing about its models (llama.cpp, vLLM) has all of them listed.

**`/models`** shows the lists: alone it opens a menu of the providers that
fetch, then of a provider's models, each `enabled` or `disabled` with its
context, `image` and thinking levels; picking one switches it on or off. It
writes the provider's `models` in `settings.json`, so the change stays.
`/models <provider> <model>` does the same without the menu. A key pinned to
a model you disable is told so: it cannot switch to the model until you
enable it again.

### Switching models at runtime

- **`/model`** — open a menu of the available models (↑↓ move, typing filters, enter switches, esc cancels)
- **`/model <name>`** — switch to a specific model (may cross providers; API key and base URL are reconfigured automatically)

Switching mid-conversation preserves your conversation state — only the LLM endpoint changes.

### Agent modes and presets

Two settings shape the agent prompt. **`agentPresets`** is *who* answers:
a list you cycle with ↑/↓ inside any agent mode. **`agentModes`** is *how* it
answers: each trigger character can be read-only, terminal-only, or carry its
own system prompt. Two keys are there without any settings: `>`, the agent,
and `?`, which [explains the terminal](#-explain-what-the-terminal-shows).
**`/settings keys`** sets the keys up from the prompt (below), so you rarely need
to write `agentModes` by hand.

```json
{
  "agentPresets": [
    { "label": "claude opus", "backend": "claude-code", "model": "opus" },
    { "label": "strata qwen", "backend": "ash", "provider": "strata", "model": "qwen3.8-flash-next" },
    { "label": "pi deepseek", "backend": "pi", "model": "deepseek-chat" }
  ],
  "agentModes": {
    "=": {
      "label": "man",
      "readOnly": true,
      "systemPrompt": "The user wants a command. Stage exactly one with suggest_command, then explain each flag in one short line."
    },
    "#": { "label": "terminal", "terminalOnly": true, "share": false },
    "\"": { "label": "tutor", "systemPromptFile": "~/.agent-sh/prompts/tutor.md", "systemPromptMode": "replace" },
    "+": { "label": "orchestrator", "backend": "claude-code", "agent": "orchestrator" }
  }
}
```

A key can also name a Claude Code agent, as `+` above: its queries run like
`claude --agent orchestrator` — Claude Code uses the prompt, tools and model of
the agent file it finds (`~/.claude/agents/orchestrator.md`, the project's
`.claude/agents/`, plugins, built-ins; agent-sh does not read the file). Only
claude-code runs an agent, and only with access `rw` or `j`: on another backend,
or in `r` and `t`, the query is refused, and ash never answers in its place.
The model and the instructions are the agent's own, and each agent keeps its
own conversation, so `-` (plain Claude) and `+` do not mix.

What `/settings` changes is saved to `settings.json` and applies at once. A
change you make to `settings.json` by hand is read at the next start: leave
agent-sh (`exit`, Ctrl-D, `agent-sh exit` or `> /exit`) and start it again.

#### `/settings`: set it up from menus

`> /settings` opens a menu of what can be set from the prompt, each with its
value now. ↑/↓ move, typing filters, Enter opens the next menu, Esc closes
it.

```
ash (strata/swift-1.5) ● ❯ /settings
   keys         > agent · ? explain · - claude · " read-only · # opens > — 6 free
   backend      pi — your backend; a key without a backend of its own asks it (installed: ash, claude-code, pi)
   theme        default — the colours (default, vibe)
   output       normal — how much of a turn is drawn (Ctrl-O cycles it)
   focus        light — how the frame moves in focus output
   models       strata 3 of 40 — the models the model picker offers
```

| Section | What it sets | Shortcut |
|---|---|---|
| `keys` | the keys that open agent modes, below (`agentModes`) | `/<key>`, below |
| `backend` | **your backend**: the one agent-sh starts on and keys without a backend of their own ask (`defaultBackend`) | `/backend` |
| `prompt` | opens a prompt file for the keys in the editor, see [Editing the prompts](#editing-the-prompts) | `/prompt` |
| `system-prompt` | opens `~/.agent-sh/AGENTS.md`, what ash is told in every conversation, in the editor | `/system-prompt` |
| `theme` | the colour theme (`theme`) | `/theme` |
| `output` | how much of a turn is drawn (`outputMode`), see [Output modes](#output-modes-how-much-of-a-turn-is-drawn) | `/output`, Ctrl-O |
| `focus` | how the frame of `focus` moves (`focusAnimation`); unlike `/focus <animation>` it does not turn focus on | `/focus` |
| `models` | which models a `fetchModels` provider offers, see [Fetching the model list from the API](#fetching-the-model-list-from-the-api) | `/models` |

Every level can be typed instead: `/settings theme vibe`, `/settings output
clean`, `/settings keys ? access r`. Alone, outside the shell's menus (ashi,
`input-mode:run`), `/settings` prints each section's line and `/settings
<section>` what it is set to. The model and the thinking level are not
here: each key has its own, set with ← in its prompt or in its menu below.
Extensions can add sections of their own (see
[Extensions](extensions.md#settings-sections)).

##### Editing the prompts

`/system-prompt` opens `~/.agent-sh/AGENTS.md`: your standing instructions,
which ash gets in every conversation (the other backends read their own files,
such as `~/.claude/CLAUDE.md`). `/prompt` lists the prompt files in
`~/.agent-sh/prompts`: pick one, or `new` and type a name (`/prompt new
tutor.md`); a path opens any other file. `/settings keys ? prompt edit` opens
the prompt file the key `?` has.

The editor runs at the shell prompt, and the agent prompt comes back when you
close it. A saved change counts from your next question. The agent does not see
the editor among your commands, and fish leaves it out of its history (bash and
zsh when they ignore commands that start with a space).

The editor is **vim**. Another one goes into `settings.json` as a shell command:
`"editor": "nvim"`, `"editor": "code --wait"`. Where vim is not installed it is
`$VISUAL`, then `$EDITOR`, then `vi` or `nano`. (vim comes before the variables
because NixOS sets `EDITOR=nano` unless you change it.)

##### `keys`: set up the keys

`/settings keys` lists every key that exists, each with what it asks and may
do, then `new` for the free keys. `new` lists them, each in the colour it
would wear; pick one and set it up as any other key.

```
ash (strata/swift-1.5) ● ❯ /settings keys
   >            agent · pi (your backend) · read-write · also # , '
   ?            explain · pi (your backend) → ash · terminal only
   -            claude · claude-code · read-write
   "            read-only · ash (mistral/deepseek-v4) · read-only
   #            opens > (agent)
   new          set up a free key: < + = @
```

Pick a key and its fields come up; pick a field and its values do, the
current one marked:

```
/settings keys ?                   /settings keys ? access
   backend    pi (your backend) → ash rw   read-write
   model      ash's current model     r    read-only …
   access     terminal only           j    jailed …
   history    on — …                  t    terminal only … (active)
   color      default — yellow
   prompt     the terminal explainer (built in), added to the backend's own
   label      explain — type a new one
   remove     take ? away
```

In an agent prompt, ← past the picker's leftmost switch opens this menu for
the key you are in (below). There a field you set brings you back to the
key's menu, on that field, and Esc in a field's values goes back to it; Esc
on the key's menu closes it.

| Field | Values |
|---|---|
| `backend` | `default` (your backend, set in `/settings backend`) or one of the installed backends; each is marked with what it cannot enforce for this key and whether ash answers in its place |
| `model` | `default` (the backend's current model) or one of the models of the backend that answers; a model pins that backend too |
| `access` | `rw`, `r` (read-only), `j` (jailed), `t` (terminal only) |
| `web` | only with access `j`: `on`, `off` (the key's own `jail.web`) or `default` (the `jail` section's) |
| `history` | `on`, `off` (a folder agent) |
| `color` | `default` (the key's own colour), a colour name (`red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `gray` (or `grey`), `bright-red`, `bright-green`, `bright-yellow`, `bright-blue`, `bright-magenta`, `bright-cyan`, `orange`, `pink`, `purple`; each listed with a ■ swatch in it), or `hex`: Enter leaves `/settings keys ? color hex ` in the input to type `#rrggbb` (or `#rgb`), saved as `color`. The key's line in `/settings keys` says `colour <name>` when it has one |
| `prompt` | `default` (the terminal helper or explainer agent-sh adds, or with history off the backend's own), a file from `~/.agent-sh/prompts` (each is listed; a path names any other file, saved as `systemPromptFile`), `edit` once the key has such a file (opens it in the [editor](#editing-the-prompts)), or `text`: Enter leaves `/settings keys ? prompt text ` in the input to type the instructions on one line (saved as `systemPrompt`). The key's line in `/settings keys` names its prompt file |
| `prompt-mode` | only once the key has a prompt of its own: `append` (added to the backend's own instructions) or `replace` (sent instead of them; the access rules stay), as `systemPromptMode` |
| `label` | Enter leaves `/settings keys ? label ` in the input: type the name |
| `remove` | takes the key away; a built-in key (`?`) is turned off (`"?": false`), and the aliases of a removed key go with it. `>` stays |

A free key becomes a key with the first field you set, and an alias
(`"#": ">"`) becomes a key of its own, starting as a copy of the mode it
opened. Each change is saved to `agentModes` in `settings.json`, the keys are
registered again at once (the ← picks of the session start afresh), and a
line says what changed: `? explain: backend claude-code (saved)`. Every menu
level can be typed instead: `/settings keys ? access r`, `/settings keys @
model opus`; a free key needs no `new` when typed (`/settings keys @ access
r` is `/settings keys new @ access r`). Alone, outside the shell's menus,
`/settings keys` prints your backend, every key and the free ones.

#### `/?`, `/>`, `/#` …: one command per key

Every key that exists — a key of its own or an alias, not a free key — has a
command named `/` and the key. The commands follow `/settings keys`: a key
added, removed or relabelled gets, loses or updates its command at once.
`/help` lists them.

- **`/?`** alone, in any open mode, switches into the `?` mode, as typing `?`
  on an empty input does. It is not run as a command and not kept in the
  input history; in the mode already open it only empties the input.
- **`/? `** (with a space) opens the key's menu: `print` first, then the same
  fields as `/settings keys ?`.
- **`/? <field> <value>`** sets the key up as `/settings keys ? <field>
  <value>` does: `backend`, `model`, `access`, `web`, `history`, `color`,
  `prompt`, `prompt-mode`, `label`, `remove` (`/? access r`, `/# color
  orange`).
- **`/? <backend>`** right after the key picks its backend: `/- claude-code`
  is `/settings keys - backend claude-code`. A field name wins over a backend
  of the same name; anything else is refused with the list of fields and
  backends.
- **`/? print`** prints the key's mode card whole — backend, model, thinking,
  the access and jail rows, history, whether its answers are shared with other
  keys, colour, a `keys` row naming its aliases, and every line of its prompt,
  wrapped inside the box instead of cut at 5
  lines — then its entry in `settings.json`, pretty-printed:

```
╭  local #  ──────────────────────────────────────  ← ↑↓ to change  ╮
│ backend    ash                                                    │
│ model      strata/swift-1.5                                       │
│ access     read-only                                              │
│ history    on — your recent commands and output reach the agent   │
│ shares     yes — its answers can reach other agent conversations  │
│ colour     ■ orange                                               │
│ prompt     terminal helper, added to the backend's own:           │
│            You are a terminal helper: the user works in their     │
│            shell, and the commands they ran, with their output,   │
│            reach you as <shell_events>.                           │
│            …                                                      │
╰───────────────────────────────────────────────────────────────────╯
agentModes["#"] in settings.json:
  {
    "label": "local",
    "readOnly": true,
    "color": "orange"
  }
```

A built-in key without an entry of its own says
`agentModes["?"]: none — the built-in key`; an alias shows its own entry
(`">"`) and the card of the mode it opens. Outside the shell's input (ashi,
`input-mode:run`) a bare `/?` prints the key's line.

#### `?`: explain what the terminal shows

`?` is built in: a terminal-only mode with history on, labelled `explain`.
It sees your terminal's text: the commands you ran and their output
(`<shell_events>`), plus recent answers from other agent keys
(`<agent_events>`). It has no tools to read files, list folders or run
commands, only `suggest_command` to stage one at your prompt. Its
instructions say so, and tell it to explain what the terminal shows, quote
the lines that matter, and name the command that would show what is missing.
Unlike the other keys it closes after the answer: you are back at the shell,
with at most one command staged at your prompt. A command it stages is drawn
once as `→ at your prompt: <command>`, not as a tool run with `✓`.

```
fish> ls /srv/data
ls: cannot access '/srv/data': Permission denied
ash (strata/swift-1.5) ○ ? why
```

On a backend that cannot hold terminal-only (pi, ACP agents) ash answers `?`
instead (below). Make it your own with `/settings keys ?`, or with a
`"?"` entry in `agentModes`, which replaces it; `"?": false` turns it off.

#### ← then ↑/↓: pick the thinking level, the model and the switches

The agent prompt names the backend and model it answers on
(`pi (deepseek-v4-1-flash-1017) ● ❯`), with the mode's sign in its own colour
(`>` cyan, `#` magenta, `?` yellow …; see [Choosing trigger characters](#choosing-trigger-characters)),
and the box around your query repeats that sign. The whole turn takes the
key's colour: what you type, the box and the query in it, the spinner, the
rules around the answer, the turn's tool lines (they were always yellow) and
the selected row of the menus under the prompt (always cyan). A key's
[`color`](#mode-options) replaces its own colour (`/# color orange`); only
what is drawn after the change takes it, the output already in the terminal
stays as it was printed. Press **←** on the empty input (or
with the cursor at the start of your text) and the picker opens on the
thinking level, right of the model (on the model, when the backend that
answers the key has no levels), with the mode's switches on its left. On a
backend that runs agents (claude-code) with access `rw` or `j`, an `agent`
switch sits left of the model, so the switches left of it take one **←** more.
The next **←** highlights the model; every further **←** moves one switch to
the left, **↑/↓** change what is highlighted:

```
The ← picker, in an agent mode with the cursor at the start of the input:
  ←         h:on  rw  ash (strata/swift)  [think:high] ↕ ● ❯   ↑↓  thinking level (when the backend has one)
  ← ←       h:on  rw  [ash (strata/swift)] ↕ ● ❯   ↑↓  model (or preset)
            on claude-code, think:default or the discovered effort level sits right of the model;
            agent sits left of it:  h:on  rw  [agent:orchestrator]  claude-code (Opus 5.6) [think:default] ↕ ● ❯
  ← ← ←     h:on  [rw]  ash (strata/swift) ↕ ● ❯   ↑↓  rw → r → j → t   read-only, jailed, terminal only
            in j, w comes first:  h:on  j  [w:on]  ash … ◐ ❯   ↑↓  the jail's web on ⇄ off
  ← ← ← ←   [h:on]  rw  ash (strata/swift) ↕ ● ❯   ↑↓  history on ⇄ off
  ← ← ← ← ← the mode's settings: /settings keys <key> (backend, model, prompt, …)
  type  with the model or the agent highlighted: search (deeps → every deepseek, orch → orchestrator)
  →  back to the right (past the model: back to typing)
  ⏎  show the mode card · Esc  undo every change · changes are saved to settings.json
```

| Key | While the picker is open |
|---|---|
| ← / → | move to the switch on the left / right; → past the model goes back to the input, ← past the leftmost switch keeps the picks and opens the mode's settings (the key's menu in [`/settings keys`](#keys-set-up-the-keys): backend, model, system prompt, …) |
| ↑ / ↓ | change the highlighted switch, or step to the previous / next model |
| letters | with the model or the agent highlighted: search. The models whose name or provider contains the text, or the agents whose name does, are listed under the prompt (the matched letters in white), the first is picked, ↑/↓ step through just those; ⌫ takes a letter back |
| Enter | print the mode card (below) and go back to the input; nothing is sent |
| Esc, Ctrl-C | undo every change made since ← |
| any other key | keep the picks and type as usual |

The switches:

| Switch | Values | Effect |
|---|---|---|
| `think` | the backend's own levels (ash by default: `off`, `low`, `medium`, `high`, `xhigh`; a model's `reasoningLevels` or pi's own list may differ; claude-code offers `default` plus the current model's discovered effort levels) | the thinking level of this key's queries (as the `thinking` option). Shown when the backend that answers this key has levels, including a discovered claude-code registration while another backend is active. On ash and claude-code the level applies to that key's queries only: the global `thinkingLevel` (`/thinking`) is not changed, and keys without a level of their own keep it. `default` on claude-code leaves `--effort` out; an unsupported level is omitted with one warning. On pi the key's level is set on pi's session when its query is sent. |
| `rw` | `rw` → `r` → `j` → `t` | read-write, read-only (as the `readOnly` option), jailed (as the `jail` option: files change only in the project, see [Jailed mode](#jailed-mode-the-agent-in-a-sandbox)) or terminal only (as the `terminalOnly` option: no tools, the answer from the terminal's text; the key closes after it). The indicator follows: `●` read-write, `○` read-only, `◐` jailed. Going between `t` and the other levels starts a new conversation. Where no jail can be built (no bubblewrap) pi and ACP agents cannot hold `r`, so ash answers instead and the prompt names it; the switch shows `r!` / `j!` only when no backend here can, and then queries are refused, never run unrestricted. |
| `w` | `w:on` ⇄ `w:off` | only with `j`, right of it: the jail's web (as the `jail` option's `web`). On: the internet, nothing on your machine. Off: loopback only; nix still downloads through its daemon, and a whole agent still reaches its own API. |
| `agent` | `agent:none` → the agents the backend lists → any agent a key names | the Claude Code agent this key runs as (as the `agent` option). Shown only where an agent can take effect: access `rw` or `j` on a backend with the `agent` capability (claude-code); when a key has an agent set it always shows, drawn dim with `!` where the agent cannot take effect, so it can be set back to `none`. ↑/↓ step `none`, then the agents claude-code lists, then any agent a key names; typing filters them, as for models. The list is the bridge setting `"claude-code": { "agents": ["orchestrator"] }` when set, else the names Claude Code reported on its last start in this agent-sh — everything it loaded: yours, the project's, plugins', and built-ins such as `general-purpose`, `Explore`, `Plan`. Before the first claude-code query, without the setting, only `none` and the agents keys name are offered. |
| `h` | `h:on` ⇄ `h:off` | terminal and agent history (as the `history` option). On: your recent commands and their output reach the agent, a terminal helper, and unseen answers from other keys can arrive as `<agent_events>`. Off: a **folder agent**, a fresh coding agent in the agent's folder that sees neither kind of history; eligible turns count as sent. Turning it over starts a new conversation. |

Enter prints the mode at a glance above the prompt:

```
╭  agent ❯  ─────────────────────────────────────────────────  ← ↑↓ to change  ╮
│ backend    ash                                                               │
│ model      strata/swift-1.5                                                  │
│ thinking   high (the backend's)                                              │
│ access     read-only                                                         │
│ history    on — your recent commands and output reach the agent              │
│ shares     yes — its answers can reach other agent conversations             │
│ colour     ■ cyan (the theme's accent) (the key's own)                       │
│ prompt     the backend's own (CLAUDE.md, AGENTS.md, skills)                  │
╰──────────────────────────────────────────────────────────────────────────────╯
```

With `j` the card adds what the jail reaches: `web`, `api` (a whole agent
with the web off), and the `writable` and `readable` folders of your
settings.

On a claude-code key the card has an `agent` row too: the name, `none — Claude
Code's own main agent`, or the name with why the agent cannot take effect
(`— needs rw or j access, queries are refused`, `— <backend> cannot run
agents, queries are refused`). With an agent set, the `model` row says
`the agent's own (<name>)` and the `prompt` row too: the agent file's model
and instructions apply, not the backend's.

The switches, the thinking level, the agent and the model are saved to `agentModes` in
`settings.json`, on the key you opened (an alias saves the key it opens), when
the picker closes keeping them (Enter, →, or any other key); a preset picked
there is saved as that key's `preset`, the thinking level as its `thinking`,
the agent as its `agent` (`none` removes it).
Esc undoes every change instead. `/settings keys <key>` sets the access and history
from a menu, and the mode options `readOnly`, `jail`, `terminalOnly`, `history`,
`thinking` and `agent` set them by hand.

#### `!command`: run a command from the agent prompt

A key that is not terminal-only (`rw`, `r` or `j`: `>` among them) stays open
after each answer: the prompt comes back, empty, for the next question.
Backspace on the empty input leaves it, and so does Ctrl-C; with a picker, a
menu or the list of earlier prompts open, Ctrl-C backs out of that first.
While an agent works, Ctrl-C cancels the turn and the mode stays open.

In an agent prompt, `!` runs the rest of the line in your shell, as in coding
agents: you are back at the shell prompt and it runs there, as if typed.

```
agent ● ❯ !make test                     ⏎   runs in your shell
one@host ~/project> make test
…
```

A command the agent stages waits in the mode's own line, the same way:

```
agent ● ❯ !make LIBFOO=/opt/foo test      ⏎   runs in your shell
one@host ~/project> make LIBFOO=/opt/foo test
…
```

Enter runs it in your shell, as if you had typed it there. When it is done,
the mode opens again by itself: the same key, an empty input, waiting. The
agent is not asked anything; the command's output reaches it with your next
query, with history on.

A terminal-only key (`t`, `?`) has no mode to come back to: its answer stages
at most one command, and you are back at the shell.

##### `!!command`: and the agent looks at the result

With two `!` the command runs in your shell in the same way, and when it is
over the agent is asked what happened:

```
agent ● ❯ !!make test                    ⏎   runs in your shell
one@host ~/project> make test
…
╭ ❯ ───────────────────────────────────────╮
│ I ran `make test`. Say briefly what …    │
╰──────────────────────────────────────────╯
  One test fails: …
agent ● ❯ !!make test LIBFOO=/opt/foo        a next command, if one makes sense
```

- A next command the agent stages waits as `!!command`: Enter runs it and the
  agent looks at that one too. Delete one `!` to only run it, or Backspace the
  line away to stop.
- The agent sees the output and the exit status once the command is over, not
  while it runs. A command that runs on (a server, `journalctl -f`) is looked at
  when you end it with Ctrl-C.
- It is your shell, so `sudo` can ask for its password, and a read-only or
  jailed key does not hold the command back: you typed it.
- With history off (`h:off`) the agent sees this one command and no other.
- A terminal-only key takes `!!` as well: it answers, and you are back at the
  shell.
- `!!` alone is a question like any other text. For the shell's own `!!` (bash,
  zsh: the last command again) type `! !!`, or `!! !!` to have it looked at.

The list is what `/model` lists for the backend the mode answers on: pi's
models, ash's providers, or claude-code's `models` setting. Without that
setting, claude-code asks the installed CLI for its models in the background
when the backend starts (5 seconds at most), and offers that list without the
`default` and `overflow` entries. A mode pinned to another backend
(`"-": { "backend": "claude-code" }`) lists that backend's models, also before
it ever ran. The pick belongs to the mode: its queries
switch to it first, and the picker saves it to the key when it closes keeping
it; a pinned mode keeps its other options (`readOnly` stays read-only). A
`/model` or `/backend` command, which saves, replaces the pick of the modes
that follow your backend. With `agentPresets` set, the model switch steps
through the presets instead.

Models are named `provider/id` where the provider says more than the backend
(`ash (strata/swift-1.5)`, `pi (mistral/large)`) and by their id otherwise.
Claude Code reports a display name with its discovered models, so the prompt
can say `claude-code (Opus 5.6)` while the id stays `opus`; the next query's
`system/init` corrects the name when the alias moved or an agent file picked
the model. `modelLabels` in `settings.json` wins over that backend-reported
label, then the id is the fallback, keyed by `provider/id` or the bare id; it
applies to the prompt, the picker and the title of the query box:

```json
"modelLabels": { "strata/swift-1.5": "swift", "deepseek-v4-1-flash-1017": "ds-flash" }
```

#### `>>`: ask two models side by side (ash)

Type `>` on the empty `>` prompt and a second agent joins: both get your next
question, and you compare their answers. The prompt names both models:

```
ash (strata/swift + mistral/large) ○ ❯❯ why does the build fail?
 1 strata/swift ✓ 4s                │ 2 mistral/large ⠼ 9s
  The linker does not find libssl.  │  Two things are wrong. First, …
```

While they work, their answers grow next to each other. Under 80 columns they
are one above the other. When both are done, the columns go away and the whole
answers stand in your terminal at full width, the first one, then the second
one, each with its time and tokens.

- **The first agent is `>` itself**, with its model, thinking level and
  conversation. **The second** starts with a copy of that conversation and then
  keeps its own: it sees its own answers, not the first one's.
- **← picks the second model** from ash's models: ↑/↓ steps, typing searches,
  Enter shows both. It is saved as `">>"` in `agentModes`. Without a pick it is
  the first ash model that is not the one of `>`.
- **Both are read-only**, whatever `>` may do, so two agents never change the
  same files. When `>` is terminal-only, both are.
- **`!command` and `!!command`** work here too. After `!!make test` both say what
  happened.
- **Of the commands they suggest**, the first agent's waits in your prompt. The
  second's is only shown, as `→ suggests: …`.
- **Text you send while they work** is the next question for both. Ctrl-C stops
  both.
- **Backspace** on the empty prompt goes back to `>`, which continues with the
  first agent. The second one is forgotten then, and also after `/new`, or when
  you ask ash something from another key. Esc only leaves for the shell: `>>`
  goes on with both.

Both models must be on ash, because only one backend runs at a time: when `>`
asks another one, `>>` says so and asks nothing. Each question costs the tokens
of two. Only the first agent's conversation is saved.

```json
"agentModes": {
  ">>": { "provider": "mistral", "model": "large" }
}
```

`">>": false` turns it off, and `>` on the empty prompt is text again. To start
a question with `>`, paste it or type a space first.

#### Typing while the agent works

While an agent works you can type: nothing of it reaches the shell. Two rows
stay pinned under the output: the spinner line and, under it, the mode's
prompt line, as that prompt looks, with the cursor in it:

```
⠋ Thinking... 6s · 1 queued
ash (strata/swift) ● ❯ also fix the deploy script
```

The output scrolls above them, and lines that leave the screen go to the
terminal's scrollback as before: no scroll region, no alternate screen. While
the output is shorter than the screen the footer sits right under it; once
the screen is full it stays on the bottom rows.

What you type is always shown there, also while the answer streams. The line
is a real editor: ←/→ move the cursor, Home/End jump to either end (Ctrl-A,
Ctrl-E), Ctrl-B/Ctrl-F move one column, Delete and Ctrl-D remove the
character under the cursor and Backspace the one before it, Ctrl-U clears the
line, Ctrl-K clears from the cursor on, Ctrl-W deletes the word before,
Alt-B/Alt-F move by word, Alt-D deletes the word after and Alt-Backspace the
one before; Shift-Enter puts a line break, shown as `↵`; a text longer than
the line scrolls sideways, cut with `…`. A terminal's own reply never becomes
text.

Enter sends it. ash takes the text into the running turn at its next step: it
shows there as its own query box, and the spinner counts what waits
(`1 queued`) until then. claude-code, pi and ACP agents cannot take it
mid-turn; they ask it as the next query of the same key when the turn ends.

Esc clears the text, and Ctrl-C cancels the turn. On the empty line, Esc
opens the last `/side` panel again, when there is one
([`/side`](#side-ask-on-the-side-in-a-panel-ash)). A message cancelled before
the agent took it is said out loud, so it does not vanish:
`not sent (cancelled): also fix the deploy script`. Text still in the line
when the turn ends goes back into the mode's input. Ctrl-T and Ctrl-O work
there too, as they do in an agent prompt.

The footer steps aside while a command the agent runs in your shell
(`user_shell`) or a tool's own prompt (a permission question) draws, and comes
back under it. A turn that was not asked from a mode — a script, a remote
session, an overlay — has no footer and draws as before.

#### Output modes: how much of a turn is drawn

`outputMode` says how much of a turn is drawn:

| Mode | What is drawn |
|---|---|
| `normal` | the default, as before: the query box, the thinking, the tool lines and their output, the answer, the usage line (tokens, context, and the time the turn took: `⬆ 1234  ⬇ 56  ctx: 1.2k/128k (1%) · 12s`; a backend that reports no usage, such as a bridge, gets the time alone). Its caps stay: tool output cut to `maxCommandOutputLines` lines, read output to `readOutputMaxLines`, diffs to `diffMaxLines`, and five members of a read or search batch |
| `clean` | the question and the answer only: no thinking, no tool lines or tool output, no usage line; a staged command still shows |
| `think` | `clean` with the thinking: the question, the agent's thinking text as it streams (dimmed), the text it writes between steps, and the answer under a thin rule; no tool lines or tool output, no usage line; a staged command still shows. It shows what the backend streams as thinking: ash's model, Claude Code, pi or an ACP agent such as Vibe |
| `full` | everything, nothing cut: the thinking text, each tool call's exact arguments under its line (pretty-printed JSON; a lone command as `$ <command>`), every line of the tool's output (no `… more lines`), whole diffs and every member of a read or search batch; long lines wrap instead of being cut |
| `focus` | while the agent works, nothing of the turn: your question in a box, framed in the colour of the key you asked with, and under it the prompt line you type in. When the turn ends it is drawn in one piece, as `clean` is: the question's box (with the time the turn took), the final answer, the commands it staged (`→ at your prompt: …`), errors and `(cancelled)` |

For Claude Code, the bridge asks for `--thinking-display=summarized` during
model discovery and passes it to queries when accepted. If the installed CLI
rejects that hidden option as unknown, discovery retries without it and the
flag stays out of later queries.

`/output clean`, `/output think`, `/output normal`, `/output full` and
`/output focus` set it and save it to `settings.json`; `/output` alone says
which one is on. Ctrl-O cycles them without a command — `normal` → `think` →
`clean` → `focus` → `full` → `normal`, going on from the saved mode — at the
shell prompt, in an agent prompt and while an agent works.
Ctrl-T still toggles just the thinking text; `full` and `think` turn it on,
and leaving them puts it back as it was.

`clean` and `think` hide the tool calls, so what comes after one starts on a
new paragraph rather than running on from the text before it, and the spinner
runs while the tool does:

```
  Let me check the config.

  then I think more            (dimmed: thinking, in think)

  and once more
  ──────────────────────────
  The answer.
```

In `focus` a turn asked from a mode draws nothing while the agent works: no
thinking, no tool lines or their output, no diffs, no usage line, no streamed
text — only your question, in a box, and the prompt line under it, as in
[Typing while the agent works](#typing-while-the-agent-works):

```
╭─ ❯ ───────────────────── ash/strata/swift ─╮
│ also fix the deploy script                 │
╰──────────────────────────── 6s · 1 queued ─╯
ash (strata/swift) ● ❯
```

The key's sign sits on the left of the top border and the backend and model on
the right; the elapsed time and `· N queued` in the bottom one. The question
keeps at most three rows (`… N more lines` after two). The frame moves so a
still screen still says the agent works. `focusAnimation` picks how:
`"light"` (the default: a light runs around the frame, about one lap every
2.4 s), `"pulse"` (the whole frame slowly brightens and dims, every 2 s) or
`"off"` (a still frame). `/focus light`, `/focus pulse` and `/focus off` set
and save it and turn focus on.

`/focus` alone toggles focus: off goes back to the mode that was on before
(`normal` when it is not known), and alone it never opens a menu.

When the turn ends, it is drawn in one piece: the question's box (each
question of the turn, also the ones you steered in; the last box keeps the time
the whole turn took in its bottom border, as `╰──── 12s ╯`), then the final
answer — the text after the agent's last tool call; what it wrote before a tool
call is narration and is left out — then the commands it staged
(`→ at your prompt: …`), errors and `(cancelled)`.

Switching the mode while the agent works applies at once. Into `focus`, what
is drawn so far stays, nothing more of the turn is drawn, and the footer shows
the question's box; when the turn ends, the answer comes as above, without the
question's box again. Out of `focus`, the footer shows the spinner again, and
what the agent did while hidden is drawn at once, as the new mode draws it,
with the times it really took; then the turn goes on live. Switching between
`normal`, `think`, `full` and `clean` changes what is drawn from then on;
leaving `think` while the agent thinks ends the thinking under its rule. A turn that
is over stays as it was drawn. A turn with no footer, not asked from a mode,
draws `focus` like `clean`.

#### Esc: go back to an earlier prompt

In an agent prompt, Esc steps back one level each time you press it:

1. With text typed: the text is cleared.
2. On an empty prompt: the conversation is listed. On ash it is a tree —
   main, its prompts, and each sidequest under the prompt it started from
   ([Sidequests](#sidequests-ash)); on the other backends, your earlier
   prompts, newest first (where the backend lists them). ↑/↓ choose a row,
   and typing closes the list. On the flat list, Enter goes back to just
   before the one picked: that prompt and every answer after it are
   forgotten, and its text is put in the input to change and send again. On
   the ash tree, Enter opens the row's menu, where going back is one of the
   items. Where nothing is asked yet there is no tree: on ash, Esc then lists
   the saved conversations of this folder that this key started, and Enter
   resumes one ([Resuming a conversation](#resuming-a-conversation-ash)).
3. In that list (or with nothing to go back to, and none saved): you are
   back at the shell. Esc in the saved list the tree's last row opened goes
   back to the tree instead.

Backspace on the empty input leaves the mode as well, and so does Ctrl-C; with
a picker, a menu or that list open, Ctrl-C backs out of it first, as Esc does.
While the agent works, Ctrl-C cancels the turn and the mode stays open.

The flat list works on pi (pi's own session tree, as Esc Esc in pi) and
claude-code (the next query resumes a fork of the session at that point, so
the old transcript stays as it was); ash shows the tree instead. The list
holds the prompts of the backend this key asks; prompts that compaction
folded away are not in it.

At the shell prompt a lone Esc does nothing to agent-sh's keys in fish. In
bash and zsh, Esc makes the next key an Alt key (Esc . is Alt-.), which goes
to the shell; a key that can fill the line (Alt-., Alt-<, a completion) keeps
the agent keys off until you press Enter, Ctrl-C or Ctrl-U.

#### Sidequests (ash)

On ash, the list Esc opens is the conversation as a tree: `main`, its
prompts, and each sidequest under the prompt it started from. A sidequest
is a line of conversation of its own, started after the answer of a prompt
you pick; main stays as it was, and what the side asks and finds does not
land in it. Oldest at the top, the selection starts on the row you are on
(`● here`):

```
main
├─ fix the failing build
├─ add a test for the parser
│  └─ ◇ why is the bus synchronous?      2 prompts
└─ refactor the parser                   ● here
⏎ choose · Esc leave
```

The path from main to the quest you are in is expanded, its prompts listed;
every other sidequest is one gray row, its first prompt and `N prompts`.
Enter on a row:

- a prompt: a menu with `sidequest from here` (a new sidequest after that
  prompt's answer) and, on the prompts of the quest you are in, `go back and
  edit this prompt (forgets what came after)` — the go back of the flat
  list;
- main while you are in a sidequest, or the sidequest a nested one came
  from: `back to main with a summary` and `back to main, leave main alone`
  (named after the quest you return to);
- another sidequest: switch into it and continue it;
- the quest you are in: close the tree;
- the last row, `earlier conversations…` (when there are saved ones): the
  same list Esc opens on a fresh prompt, and Esc in it goes back to the tree
  ([Resuming a conversation](#resuming-a-conversation-ash)).

With a summary, the sidequest's model first writes a few short lines (no
tools). They are printed in full for you to read, under a dim `summary for
main` heading, and go in front of main's next prompt: main gets what the
side found without the details. The prompt line shows a dim `side` while you
are in a sidequest. Esc in a menu goes back to the tree, Esc in the tree
leaves the mode, and typing closes the list.

Going back in a quest forgets the sidequests started in the forgotten part.
The tree is saved to disk with the conversation, after every turn, quest
start or switch and side answer
([Resuming a conversation](#resuming-a-conversation-ash)): a new
conversation is a new main with no sidequests, and `exit` and start again
still begins one — but Esc on an empty prompt lists the earlier trees and
Enter brings one back. claude-code and pi keep the flat list of earlier
prompts; an ACP agent such as Vibe answers no list, as before. On a fresh
conversation, with nothing asked yet, Esc lists the saved conversations of
this folder that this key started; with none saved, there is nothing to show
and Esc leaves at once.

#### Resuming a conversation (ash)

On ash, every conversation is saved to disk as you go: after each turn, each
quest start or switch and each side answer, the whole tree — main and every
sidequest — is written to
`~/.agent-sh/conversations/<hash of the folder>/<id>.json` (`AGENT_SH_HOME`
moves the whole directory, as it does `settings.json`). The hash keeps the
folder's name out of the path, and a small `index.json` next to the files
lists them. Everything is private: the folders are 0700 and the files 0600,
so only you can read them. A file holds the folder, the key that started the
conversation, its first prompt, when it was created and last changed, its
counts, and the whole tree. Files are kept, never pruned; a file that cannot
be read is left out of the list, not deleted.

Esc on an agent prompt where nothing is asked yet lists the saved
conversations of this folder that this key started, newest first, at most 30.
A row shows the first prompt, when it last changed (`just now`, `N min ago`,
`N h ago`, `yesterday`, or the date), and `N prompts`, `M sidequests`. The
conversation you are in is never in the list. Enter resumes the one you
pick: the tree comes back with the quest you were in, and a block shows
where you stand — its first prompt and counts, your last prompt, and its
answer. Esc leaves the mode; with none saved, Esc leaves at once, as before.

In a conversation, the Esc tree's last row is `earlier conversations…`, when
there are saved ones: Enter opens the same list, and Esc in it goes back to
the tree. The other backends have no list — claude-code, pi and Vibe keep
their own sessions.

#### /side: ask on the side in a panel (ash)

`/side <question>` asks on the side while main keeps working, and shows the
side's answer in a panel over the terminal. It is ash only and needs the
terminal shell's panel; otherwise it refuses with an error. Typed while main
is answering, it is a command, not a steer: nothing is queued into main.

The side starts from the last finished answer of the quest you are in — main,
or the sidequest you are in; a turn still running is not part of it — and runs
beside it on a child host of its own, with the key's model. It is read-only
and as confined as the key: a jailed key keeps it inside the same jail, a
terminal-only key gives it no tools at all, and it never stages a command at
your prompt.

The panel is titled with the question, which is also its first line. While a
panel is open it owns the screen: main keeps working behind it, and main's
output waits and is shown when the panel closes. In the panel:

- Enter asks a follow-up — not while the side is still answering; the panel
  says so instead;
- Ctrl-C stops the side's answer;
- Esc hides the panel: the side keeps running, and what it answered is kept.

Bare `/side` opens an empty panel to type the question in; Enter there starts
the side. A side that cannot start says so in its panel.

While main answers, Esc on the empty line opens the last side panel again.
The side is a sidequest in the Esc tree ([Sidequests](#sidequests-ash)),
marked `running` while it answers. Enter on its row opens the panel again
while main or the side is busy; once both are done, it switches into the side
instead — from then on the side continues in the main view, with the key's
normal access. Back to main works as for any sidequest: with a summary, or
leave main alone.

#### Presets: ↑/↓ picks the backend and model

With `agentPresets` set, ↑/↓ in an agent prompt cycles the list and the prompt
shows the pick (`claude opus ↕ ● ❯`). Query history moves to **Ctrl-P/Ctrl-N**;
without presets, ↑/↓ browse history as before. The selection starts at the
preset that matches the running backend/model, is shared by every mode that
isn't pinned, and applies when you send a query: agent-sh switches backend
and/or model first, then submits. A preset kept in the ← picker is saved to
that key as its `preset` when the picker closes keeping it; Esc undoes it. The
key then holds that preset (↑/↓ browse history in it), and a `/backend` or
`/model` command, which saves, re-syncs the selector to the new backend and
model.

Each preset needs a `label` and a `backend`, `model`, or both. `provider`
is only needed when a model id exists on more than one ash provider; pi and
claude-code resolve a bare id themselves. For claude-code, `model` takes the
CLI's aliases (`opus`, `sonnet`, `haiku`) or a full model id.

Switching backends keeps the conversation: the backend you come back to goes
on where it was, and an ACP agent loads its session again when it can, as Vibe
can. Within a backend, switching models keeps the conversation too. A model
switch the backend rejects (unknown id, timeout) refuses the query rather than
answering with the previous model.

#### Mode options

| Option | Effect |
|---|---|
| `readOnly` | No file writes. ash and claude-code hide their write tools and run shell commands in a bubblewrap read-only sandbox; pi and ACP agents run whole in the jail with the project read-only (details below). |
| `terminalOnly` | No tools at all: the answer comes from your terminal history (`<shell_events>`), other keys' answers (`<agent_events>`) and the conversation. Long context stays inline within `shellTerminalOnlyLines`. `suggest_command` stays available. |
| `jail` | Files change only in the agent's folder: the agent works in a bubblewrap jail built from nothing, where `nix run nixpkgs#<tool>` works ([Jailed mode](#jailed-mode-the-agent-in-a-sandbox)). `true`, or the jail's options (`{ "web": false }`) on top of the `jail` section. `readOnly` and `terminalOnly` win over it. |
| `systemPrompt` | Extra instructions for this mode. |
| `systemPromptFile` | Same, from a file (`~` expands), read again on every query so you can edit it between questions. Used when `systemPrompt` is unset. |
| `systemPromptMode` | `"append"` (default): added to the backend's system prompt. `"replace"`: only your text (plus the read-only/terminal-only rules, if set). |
| `history` | `true` (default): your recent commands and their output reach the agent, and unseen answers from other conversations can arrive as `<agent_events>`. `false`: a folder agent that sees neither kind of history (`<cwd>` still comes), and eligible turns count as sent. Switch it with the last ← in the prompt. |
| `share` | `true` (default): this key's completed answers may be handed to other conversations as `<agent_events>`. `false`: its turns are never recorded for hand-over. This is a privacy boundary for local keys; it does not change the key's own conversation. `/<key> print` shows `shares: yes` or `shares: no`. |
| `thinking` | The thinking level of this key's queries, one of the backend's own (ash by default: `off`, `low`, `medium`, `high`, `xhigh`; a model's `reasoningLevels`, pi's own list, or claude-code's discovered `default` plus effort levels may differ); unset: the backend's own level. Set with the first ← in the prompt wherever the backend that answers this key has levels. On ash and claude-code it applies to this key's queries only and leaves the global `thinkingLevel` (`/thinking`) as it is; on pi it is set on pi's session when the query is sent. |
| `agent` | The Claude Code agent this key runs as: `"+": { "backend": "claude-code", "agent": "orchestrator" }` runs its queries like `claude --agent orchestrator`, with the prompt, tools and model of the agent file Claude Code loads (`~/.claude/agents/<name>.md`, the project's `.claude/agents/`, plugins, built-ins; agent-sh does not read it). Only a backend with the `agent` capability runs it (claude-code), and only with access `rw` or `j`: in `r` and `t` the query is refused (`agent <name> needs rw or j access` — a restricted run loads no settings, so no agent could load), and on another backend too, ash never answering in its place. The model is the agent file's `model:` (the bridge leaves `--model` out of agent runs, so the file wins), the instructions the agent's own — no terminal helper; the key's own `systemPrompt` is still added, or replaces with `systemPromptMode: "replace"`. One conversation per agent: keys with the same agent, or both without one, share one, and Esc's earlier prompts and going back work per agent; a new folder, or turning history or terminal-only over, starts every one afresh. Set with the ← picker's `agent` segment. |
| `color` | The colour of everything that belongs to this key: its sign in the prompt, the box its question is drawn in, the spinner, the rules around the answer, its tool lines and the selected row of the menus under its prompt. A colour name (`red`, `orange`, `bright-cyan` …; the whole list is under [`/settings keys`](#keys-set-up-the-keys)) or `#rrggbb` / `#rgb`; unset: the key's own colour (`>` the theme's accent, cyan by default; `#` magenta, `?` yellow …), and an alias wears the colour of the mode it opens. Set with `/settings keys <key> color <value>`, whose menu lists the names with a ■ swatch; an unknown value is ignored with a warning at start. |
| `followUp` | Deprecated and ignored: the agent no longer comes back after a command from this mode ran in your terminal. A value left in `settings.json` is dropped when `/settings keys` or the ← picker saves the key. |
| `preset` | Pin the mode to one `agentPresets` label; ↑/↓ then browse history in it. |
| `backend`, `provider`, `model` | Pin the mode to a backend and/or model directly. |
| `label`, `promptIcon`, `indicator` | Prompt cosmetics; default `agent <trigger>`, the trigger itself, and `●` (`○` for read-only/terminal-only, `◐` for jailed). |

A mode pinned to a backend (`"-": { "backend": "claude-code" }`) switches to it
for its own queries only. Modes without a pin or preset pick answer on *your*
backend, the one agent-sh started on or your last `/backend`, so after a `-`
query `>` goes back there instead of staying on claude-code; its prompt names
that backend while another one is active. A pinned mode's prompt shows where its
query goes (`ash (deepseek-v4)`), not the backend that happens to be running.

`readOnly`, `terminalOnly`, `jail` and system prompts need a backend that enforces
them:

| Backend | readOnly | terminalOnly | jail | systemPrompt |
|---|---|---|---|---|
| ash | ✓ | ✓ | ✓ its tools | ✓ |
| claude-code | ✓ | ✓ | ✓ whole | ✓ |
| pi | ✓ in a jail | — | ✓ whole | ✓ |
| ACP agents (vibe) | ✓ in a jail | — | ✓ whole | — |

`jail`, and `readOnly` "in a jail", need bubblewrap ([Jailed
mode](#jailed-mode-the-agent-in-a-sandbox)); without it those backends do
not declare them.

**Where a backend cannot enforce it, ash answers.** pi and ACP agents run
their tools themselves, so agent-sh cannot hold them to terminal-only, and
ACP agents take no system prompt; they hold read-only by running whole in a
jail, so only where a jail can be built. A query that needs what its backend
cannot hold goes to ash, which enforces them all: the prompt names it
(`ash (strata/swift-1.5) ○ ?` while your backend is pi), the switch says why
(`→ ash (pi cannot enforce terminal-only)`), the mode card's backend row too,
and ← ↑↓ steps ash's models. A query that needs nothing goes back to your
backend. Only when ash is not available (no provider set up) is the query
**refused** with an error naming the gap, never run unrestricted. Switching
backends costs no conversation: the backend you come back to goes on where it
was.

**The terminal helper.** A mode with history on (`h:on`, the default) and no
system prompt of its own sends a short built-in one along: the agent stages
the next command at your prompt with `suggest_command` and says what it does,
reads the result of what you ran from `<shell_events>`, and still uses its
tools when you ask it to do the work. With `h:off` (a folder agent) nothing is
added: the backend works from its own instructions (`CLAUDE.md`, `AGENTS.md`,
skills), like a coding agent freshly started in the agent's folder. A
terminal-only mode (`?`) gets the **terminal explainer** instead: it sees only
the terminal's text and explains it. A mode's own `systemPrompt` replaces the
helper and explainer text. The helper is only sent where the
backend takes a system prompt (ash, claude-code, pi); elsewhere it is left
out, never a reason to refuse the query. Enter in the ← picker shows which
instructions a mode uses.

`readOnly: true` gives the run no write access:

- **ash**: `write_file` and `edit_file` are not offered. The agent inspects with
  `read_file`, `grep`, `glob`, `ls`, and shell commands when an OS sandbox is
  available.
- **claude-code**: only `Read`, `Glob`, `Grep` and `Bash` exist; every tool call
  passes a guard that rewrites Bash into the sandbox and denies anything else.
  The run loads no user/project settings, plugins or MCP servers, so nothing
  can add a tool behind that list.
- **pi, ACP agents**: the whole agent runs in the jail ([A whole
  agent in the jail](#a-whole-agent-in-the-jail)) with the project read-only,
  and the jail's `rw` folders too; only its own sessions stay writable. Its
  write tools fail with "read-only file system", and it is told so. Moving
  between `rw`, `r` and `j` restarts it there, the conversation kept.
- On Linux, shell commands run under **bubblewrap** with the host filesystem
  mounted read-only and a private `/tmp`. The Nix package puts `bubblewrap` on
  PATH; for npm installs, install it yourself (`bubblewrap` / `bwrap`) and make
  sure unprivileged user namespaces work. If it cannot start, shell tools are
  hidden rather than running without confinement.
- The agent gets a `suggest_command` tool. When a fix needs a write (restart a
  service, edit a config, install a package), it explains and stages one shell
  command at your prompt. Review it and press Enter to run it yourself.

#### Which folder the agent works in

The agent's folder is taken when the mode opens: the git root of the folder
your shell is in then, or that folder itself outside git. From
`~/projects/app/src`, type `>` and the agent works in `~/projects/app`. It
stays there while the mode is open, also after `!cd ../other`: the agent's
tools, its jail and the commands it stages all mean that folder.

Close the mode, `cd ~/projects/other` and type `>`: the agent works in
`~/projects/other`, and the backend starts a new conversation there — it
says `(new conversation in ~/projects/other)`. Asked from the folder its last
query worked in, a backend goes on with the conversation, also after the mode
was closed and opened again. When another backend answers in between (a key
pinned to another backend), every backend takes its conversation up again — an
ACP agent when it can load sessions, as Vibe can, a new one where it cannot —
and gets the commands you ran meanwhile. With history on, a new conversation
(another folder, a reset) still gets your recent commands
(`shellHistoryWindow`); with history off (`h:off`) it gets none of them.

Each backend remembers the folder its last query worked in, and goes on
there. On ash the conversation is saved to disk as well
([Resuming a conversation](#resuming-a-conversation-ash)): `exit` and start
again still begins a new one, but Esc on an empty prompt lists the earlier
ones of this folder.
What starts a new conversation:

| What you do                                 | The conversation                                        |
| ------------------------------------------- | ------------------------------------------------------- |
| Close the mode, `cd` elsewhere, open it again | A new one, for the new folder                         |
| Close and reopen the mode in the same folder  | Goes on, in the same folder                           |
| Turn a switch over (`h`, `rw`, a preset)       | A new one                                              |
| `exit` and start agent-sh again             | A new one, in every folder; on ash, Esc lists the earlier ones |

A new conversation still gets your recent commands when history is on, and
the settings of `~/.agent-sh/settings.json` stay as they are. On ash it is a
new tree too: main alone, no sidequests ([Sidequests](#sidequests-ash)).

The agent sees its folder as `<cwd>`. When your shell is somewhere else — a
subfolder, or after `!cd` — it also sees `<shell_cwd>`, the folder your shell
is in now: a command it stages for you runs there.

#### Jailed mode: the agent in a sandbox

`jail: true` (or ← ← ← ↓ ↓ in the prompt, until the switch shows `j` and the
indicator `◐`) lets the agent work freely in one project and nowhere else.
The jail is a bubblewrap sandbox built from nothing: only what is listed
here is in it.

```
 ~/projects/app   the project (git work tree)   read-write    ← the jail
 /nix /etc /usr   the system                    read-only
 ~                your home                     empty, but for the agent's own settings (below)
 /tmp                                           private
 network          w:on                          the internet; nothing on this machine
                  w:off                         loopback only
 nix daemon                                     nix run, nix shell, nix build (also with w:off)
 /dev/kvm                                       VMs, when your machine has it
```

```
ash (strata/swift-1.5) ◐ ❯ the tests need jq, fix the failing one
  ▶ execute $ nix run nixpkgs#jq -- '.cases | length' tests/data.json
    12
  ✎ write tests/cases.test.ts ✓
```

It works on every backend. On ash the jail holds its tools; claude-code, pi
and ACP agents such as Vibe run **whole** in it, their own process and
everything it starts ([below](#a-whole-agent-in-the-jail)).

- **The jail** is the agent's folder: the git work tree around the folder
  you opened the mode in, or that folder itself outside git: from
  `~/projects/app/src` the agent may change all of `~/projects/app`. A jail
  of `/` or of your whole home is refused before anything is sent: cd into a
  project first.
- **Not in it:** your home's files (keys, `~/.ssh`, other projects, browser
  profiles), `/run/user/<uid>` (the session D-Bus, `systemd --user`, the
  gpg and ssh agents), `/run/secrets` and the host's `/tmp`. Environment
  variables are dropped but for locale and the like, so tokens in your
  environment stay out. Readable: `~/.gitconfig`, `~/.config/git` (commits
  carry your name) and `~/.config/nix`.
- **Protected, even in the project:** files that run code later, outside
  the jail, stay read-only: `.git/config`, `.git/hooks`,
  `.claude/settings*.json`, `.claude/hooks`, `.mcp.json`, `opencode.json`,
  `.opencode`, `.pi` and `.vibe`. So `git config`, `git remote add` and
  `git push -u` fail; commits work. One that does not exist yet cannot be
  held read-only, so it is checked after each turn: what appeared there is
  moved to `~/.agent-sh/jail/quarantine/<time>/` and a note under the answer
  says so. A protected symlink (home-manager's, say) that was replaced is put
  back the same way.
- **Tools on demand.** Nothing gets installed: when the agent needs a program
  that is missing, it runs it through nix, as the jail's instructions tell it
  to: `nix run nixpkgs#jq -- . data.json`,
  `nix shell nixpkgs#python3 nixpkgs#ruff -c ruff check .`. Builds happen in
  your nix daemon and store. nix's cache for jailed runs is the jail's own
  (`~/.agent-sh/jail/home/.cache/nix`), never yours: nix trusts that cache
  unchecked. `"nix": false` leaves the daemon out.
- **VMs.** With `/dev/kvm` (`"kvm"`, on when it exists) the agent can test in
  VMs: a NixOS test (`nix build .#checks.<system>.<name>`), a whole system
  (`nixos-rebuild build-vm`) or a microvm.nix guest with user networking.
  Its instructions carry the recipes. A guest's network is the jail's.
- **Nothing outside can be switched from inside.** `sudo` cannot work in the
  jail: for `sudo nixos-rebuild switch`, or any change outside the project,
  the agent explains it and stages the command at your prompt.

##### The web: `w`

With `j` picked, a `w` switch appears right of it: ← ← ← lands on it, ↑/↓
turn the web on and off (← ← ← ← reaches the access switch). It is on unless
your settings say otherwise.

- **`w:on`**: the internet, through [pasta](https://passt.top). Nothing on
  your machine is reachable: no port is forwarded, its loopback is not
  mapped in, and its own addresses (a VPN's, your LAN's) lead nowhere.
- **`w:off`**: loopback only. nix still works: the daemon downloads for the
  jail, from outside. Flake inputs are another matter, since nix fetches
  those itself: only inputs already in the store work. The agent is told to
  use `--override-input nixpkgs nixpkgs` (the system's own nixpkgs), and,
  with the web on, to lock a flake that way for later.
- A backend that runs whole in the jail still needs its API with `w:off`:
  agent-sh runs a proxy outside the jail that lets through only that
  backend's API hosts ([below](#a-whole-agent-in-the-jail)), and the mode
  card says so (`api`).

A note under the answer names a host the jail refused
(`[jail: the web is off, so example.com was refused. …]`); telemetry is
refused without a word.

##### Settings: the `jail` section

```json
{
  "jail": { "web": true, "rw": ["~/.cache/cargo"], "ro": ["~/projects/lib"], "egress": ["llm.corp.example"] },
  "agentModes": {
    ">": { "jail": true },
    "%": { "label": "offline", "jail": { "web": false, "kvm": false } }
  }
}
```

| Option | Effect |
|---|---|
| `web` | `true` (default): the internet, as above. `false`: loopback only. |
| `kvm` | `/dev/kvm` in the jail, for VMs (default: when it exists). |
| `nix` | The nix daemon (default `true`): `nix run`, `nix shell`, `nix build`. |
| `rw` | More writable folders (`~` expands), e.g. a shared build cache. |
| `ro` | More readable folders, e.g. a sibling project. |
| `egress` | With the web off, more hosts a whole agent may reach besides its API: `host` (port 443), `host:port`, `*.example.com`. ash needs none. |

A key's own `"jail": { … }` goes on top of the section: `web`, `kvm` and
`nix` are replaced, `rw`, `ro` and `egress` added to. In `/settings keys`, a key
with access `j` has a `web` field (`on`, `off`, `default`). A folder in `rw`
or `ro` that does not exist is left out, and the mode card says so.

##### ash in the jail

ash's tools run in one jail per session, kept between calls, so the jail's
`/tmp` and home last for the session: `bash`, `read_file`, `write_file`,
`edit_file`, `grep`, `glob` and `ls` all see what the jail shows. A write
outside the project is refused before it runs, and you see it. ash itself,
and its calls to your model's API, stay in agent-sh.

- **Hidden in a jail:** `spawn_agent` and `run_workflow` (child agents would
  not inherit the jail), `terminal_keys` and `user_shell` (they type into
  your live shell), `pwsh`, and extension tools that change files without
  naming which.
- **Not covered:** an extension or MCP tool of ash's runs in agent-sh's
  process, outside the jail. One that declares `modifiesFiles` with its
  paths is checked against the project; one that changes files without
  declaring it is not.

##### A whole agent in the jail

claude-code, pi and ACP agents run their own tools, so the jail
holds their whole process: everything they run (commands, MCP servers,
hooks) is in it too. Their home holds only their own settings and sessions:

| Backend | What runs in the jail | Its own files there |
|---|---|---|
| claude-code | each query's `claude` process | `~/.claude` shared (sessions, credentials, history). Read-only: `settings*.json`, `CLAUDE.md`, plugins, skills, agents, commands, output styles, and the scripts your hooks and status line run. `~/.claude.json` is a fresh copy at each start (its writes do not come back); shell snapshots, jobs and its session registry are the jail's own. |
| pi | `pi --mode rpc` (the pi you have installed), for the session | `~/.pi/agent` shared. Read-only: `settings.json`, `trust.json`, `models.json`, `AGENTS.md`, `SYSTEM.md`, keybindings, extensions, skills, prompts, themes. |
| Vibe (ACP) | `vibe-acp`, for the session | `~/.vibe` shared. Read-only: `config.toml`, `trusted_folders.toml`, `.env`, `instructions.md`, agents, prompts, tools, skills. |
| other ACP agents | their `command` | an empty home: give them their config with `jail.rw` or `jail.ro`, and their key in `env`. |

- **Its environment**: locale and terminal variables, every `*_API_KEY`
  and `*_BASE_URL`, and the backend's own (`ANTHROPIC_*` and `CLAUDE_*`,
  `MISTRAL_*` and `VIBE_*`, `PI_*`); not `SSH_AUTH_SOCK`, `GITHUB_TOKEN`
  and the like.
- **With `w:off`**, it reaches its API through agent-sh's proxy, which lets
  through only: Anthropic's hosts for claude-code (Bedrock or Vertex when
  claude-code is set up for them), Mistral's for Vibe, the common providers'
  for pi (and the https endpoints in its `models.json`), any https
  `*_BASE_URL` you set, and your `egress` hosts.
- **Switching `j`, `r` or `w` restarts it** in the new jail, or outside it
  (`(pi: starting in a jail)`), and the conversation goes along: claude-code
  resumes its session, pi takes its session file along, an ACP agent loads
  its session again when it can. The agent is told about its jail at the
  start of the next prompt.
- **No permission prompts**: in the jail claude-code runs with its own
  permission checks off, as the jail is the boundary.
- **Not reachable**: a model server on your machine (Ollama or llama.cpp on
  `127.0.0.1`), with the web on or off: the jail has its own loopback. ash
  is not affected, since it asks its API from outside.

`r` on pi and ACP agents is the same jail with the project read-only (and
the `rw` folders too); claude-code keeps its own read-only mode (above).

##### What stays outside the jail

- **What you run**: a command the agent stages at your prompt, and
  `!command` from the agent prompt, run in your own shell when you press
  Enter. Read them first.
- **The display**: agent-sh draws every answer, outside.
- **ash** and its API calls, and ash's extension tools (above).
- With `w:off`: what the nix daemon downloads for the jail, and a whole
  agent's API calls through the proxy.

##### Nix first, other systems

The jail is built for Linux with Nix, and NixOS most of all; elsewhere it
holds less:

- **Linux without Nix**: the jail works, but without the nix daemon there is
  no `nix run`: the agent has what the system has installed (read-only), and
  `nix` options do nothing.
- **Without pasta** (the `passt` package): `w:on` shares your machine's
  network, so its services (`localhost`, your LAN, X11's abstract socket)
  are reachable from the jail. The mode card says so. Install `passt`.
- **Without bubblewrap**, or where unprivileged user namespaces are off
  (macOS, some hardened distributions): there is no jail. A `j` query is
  refused (the picker marks the switch `!`), and `r` on pi or an
  ACP agent goes to ash, whose read-only mode then hides its shell tools.

#### Aliases: more keys for one mode

A string instead of an object makes a character open another mode. On a
keyboard where `>` needs Shift, unshifted keys can open the same agent:

```json
{
  "agentModes": {
    "#": ">", "<": ">", ",": ">", "'": ">",
    "-": { "label": "claude", "backend": "claude-code" },
    "\"": { "label": "read-only", "backend": "ash", "readOnly": true }
  }
}
```

An alias is the same mode as its target (same history, same pin, the same
`input-mode` id for extensions), and the prompt shows the key you typed:
opened with `#`, the `>` mode's prompt says `#`, not `❯`, and keeps doing so
when it reopens after a response. It must name a trigger that is a mode
itself; aliases of aliases, of disabled modes or of unknown characters are
ignored with a warning.

#### Choosing trigger characters

Only these keys can open a mode:

```text
>  <  #  -  +  ,  '  "  ?  =  @
```

Each is plain ASCII, so it exists on every keyboard layout, and none starts a
command you type by hand in bash, zsh or fish. Each also has its own colour
for its sign in the prompt and the mode card, for what you type, and for the
box around the query and the rules around the answer (`>` cyan, the
theme's accent; `#` magenta, `?` yellow, `-` green …; no other key is
cyan), so the modes are told
apart at a glance; the startup banner shows every key in its colour. A key's
[`color`](#mode-options) replaces its own for everything that belongs to it
(`/# color orange`). Any other key in `agentModes` is ignored with a warning
that lists these, and the banner shows the ones still free as "Free keys"
(`/settings keys new` sets them up). Left out on purpose:

| Keys | Why |
|---|---|
| `.` `~` `/` | paths: `./x`, `. file`, `.venv/…`, `~/bin/x`, `/usr/…` |
| `!` `$` `%` `^` `` ` `` `\` | history (`!!`), variables (`$EDITOR`), jobs (`%1`), `^a^b`, command substitution, `\ls` |
| `(` `[` `{` `*` `:` `_` | subshells and fish's `(cmd)`, `[ -f x ]`, groups, globs, the `:` builtin, fish's `_functions` |
| `;` `&` `\|` `)` `]` `}` | shell operators |
| `ä` `ö` `§` … | only on some keyboard layouts |

Avoid `,` if you use the Nix `comma` tool (`, cowsay`).

A trigger fires only as the first character of an empty line, typed as a
single key. agent-sh keeps triggers out of the way of ordinary shell use:

- **Paste** never triggers: text pasted at an empty prompt (`"$EDITOR" notes`,
  `# comment`) goes to the shell as is.
- **Recalled lines**: after ↑/↓, Ctrl-P/N, Ctrl-R, Ctrl-Y or Alt-. the shell's
  line holds text agent-sh never saw, so a trigger character is just typed
  there (`echo 1` ↑ then `+1`). Triggers work again after Enter, Ctrl-C
  or Ctrl-U.
- **fish autosuggestions**: after you typed something, →, End, Ctrl-E and
  Ctrl-F accept fish's grey suggestion, so the line counts as unknown too.
- **Continuation lines** (an open quote, a trailing `\`, fish's history or
  completion pager): the shell is busy until it runs the command or you press
  Ctrl-C, so `"` closing a quote or `-` starting a flag is shell text.
- **The kitty keyboard protocol**, which fish 4 turns on in Ghostty, kitty,
  WezTerm and foot, changes how Ctrl, Alt and Esc keys arrive; agent-sh reads
  both encodings the same way.
- **A leading space** always types at the shell, whatever comes next.
- Inside a mode, another trigger as the **first** key switches to that mode;
  deleting a query down to one character does not.

### CLI Flags

| Flag | Environment Variable | Description |
|---|---|---|
| `--provider <name>` | — | Use a named provider from settings.json |
| `--model <name>` | — | Model name (overrides provider default) |
| `--api-key <key>` | `OPENAI_API_KEY` | API key for OpenAI-compatible API |
| `--base-url <url>` | `OPENAI_BASE_URL` | Base URL for API endpoint |
| `--shell <path>` | `SHELL` | Shell to use. Defaults to the shell agent-sh was launched from (bash, zsh, or fish), then `$SHELL`, then `/bin/bash`. |
| `--backend <name>` | — | Agent backend to launch (e.g. `ash`, `pi`); per-session override of `settings.defaultBackend`, does not persist. Errors out if the named backend isn't registered. |
| `-e, --extensions` | — | Extensions to load (comma-separated, repeatable) |
| `-p, --print [prompt]` | — | Run one prompt headless and exit; see [Headless mode](#headless-mode) |
| `--output <format>` | — | With `-p`: `text` (default) or `json` |
| `--no-stdin` | — | With `-p`: don't read stdin |
| `--silent` | — | Start without the startup banner; inside a running agent-sh session, exit 1 without the "already running" message. Warnings and errors are still printed |

**Precedence** (highest to lowest): CLI flags → provider profile in settings.json → `keys.json` (API keys stored by `agent-sh auth login`) → environment variables → defaults.

### General Settings

| Setting | Default | Description |
|---|---|---|
| `defaultProvider` | — | Which provider to use when no `--provider` flag is given |
| `defaultBackend` | `"ash"` | Which agent backend to activate. Set to an extension backend name (e.g. `"claude-code"`, `"pi"`) to use it by default. `/settings backend` and `/backend` switch it and save it here |
| `extensions` | `[]` | Extensions to load (npm packages or file paths) |
| `historySize` | `500` | Max agent query history entries (persisted across sessions) |
| `shellTruncateThreshold` | `20` | Shell output lines before spill-to-tempfile |
| `shellHeadLines` / `shellTailLines` | `10` / `10` | Lines kept from start/end when output is spilled |
| `shellTerminalOnlyLines` | `1000` | Lines of command output a terminal-only query (`?`) sees, newest command first; a longer output is cut in the middle. Also bounds inline `<agent_events>` answers for terminal-only and jailed queries, which cannot read the host's spill directory |
| `shellHistoryWindow` | `10` | Your last commands (with output) that a fresh agent conversation starts with: a conversation's first query, or its first after a reset. A backend + agent conversation coming back gets the commands it missed meanwhile; later queries get only what you ran since. `0` = none |
| `agentHistoryTurns` | `3` | How many unseen answers from other backend + agent conversations in the same folder reach a query as `<agent_events>`. The last 20 turns are kept in memory; `0` turns hand-over off |
| `autoCompactThreshold` | `0.5` | Fraction of the model's context window at which the auto-compact trigger fires. Stock there is no compaction strategy to answer it (`rolling-history` ships dormant) — see [Context Management](context-management.md) |
| `theme` | `"default"` | Colour theme: `"default"` or `"vibe"` (dark pinks, purples and blues). `/theme` and `/settings theme` switch it and save the choice here; a theme extension that calls `setPalette` still wins at startup |
| `contentWidth` | `"full"` | Width of agent responses. `"full"` uses the whole terminal; a number (20 or more) caps prose and code blocks at that many columns (agent-sh used a fixed 90 before) |
| `modelLabels` | `{}` | Display names for models in the prompt, the model picker and the query box, keyed by `provider/id` or the bare id; see [← then ↑/↓](#-then--pick-the-thinking-level-the-model-and-the-switches) |
| `maxCommandOutputLines` | `3` | Max tool output lines shown inline in TUI |
| `readOutputMaxLines` | `10` | Max read tool output lines shown inline (0 = hidden) |
| `diffMaxLines` | `Infinity` | Max diff lines rendered in the TUI. Defaults to no limit |
| `newFilePreviewLines` | `5` | Lines shown of a file the agent creates |
| `skillPaths` | `[]` | Extra directories to scan for skills (supports `~` expansion) |
| `editor` | vim | The editor `/system-prompt` and `/prompt` open files in, as a shell command (`"nvim"`, `"code --wait"`); see [Editing the prompts](#editing-the-prompts) |
| `startupBanner` | `true` | Show the startup banner (backend / model / extensions / skills) on launch |
| `outputMode` | `"normal"` | How much of a turn is drawn: `normal` (as before, tool output cut to its caps), `clean` (the question and the answer only: no thinking, no tool lines or their output, no usage line), `think` (`clean` with the thinking text streamed, dimmed, between the question and the answer), `focus` (while the agent works only your question, in a framed box with the prompt line under it) or `full` (nothing cut: the thinking text, each tool call's exact arguments under its line, every line of its output, whole diffs and every batch member, long lines wrapped). `/output` and `/settings output` set it and save it, Ctrl-O cycles it; see [Output modes](#output-modes-how-much-of-a-turn-is-drawn). |
| `focusAnimation` | `"light"` | How the frame of `focus` moves: `"light"` (a light runs around the frame, about one lap every 2.4 s), `"pulse"` (the whole frame slowly brightens and dims, every 2 s) or `"off"` (a still frame). `/focus light\|pulse\|off` sets it, saves it and turns focus on; `/settings focus` only sets and saves it. |
| `promptIndicator` | `true` | Mark the terminal's title with `ash` (`✳ ash` while the agent works), name the open mode in it, and let the shell show the folder there: `ash ? history · fish ~/projects` while a mode's prompt is open or its turn runs (`✳` in front while it works), `ash · fish ~/projects` at the plain shell prompt. The sign is the one the prompt shows, and the label is left out when it is only `agent <key>` |
| `agentModes` | `>` and `?` (explain) | Activation characters mapped to per-mode behaviour (`readOnly`, `terminalOnly`, system prompt, `history`, `share`), optionally a pinned preset/backend/model, or another trigger to alias (`"#": ">"`); `false` turns a built-in key off. `">>"` is the second model of [`>>`](#-ask-two-models-side-by-side-ash). `/settings keys` writes it for you; see [Agent modes and presets](#agent-modes-and-presets). |
| `agentPresets` | `[]` | Backend/model choices cycled with ↑/↓ in agent modes (history moves to Ctrl-P/Ctrl-N); see [Agent modes and presets](#agent-modes-and-presets). |
| `toolMode` | `"api"` | How tools are presented to the LLM. `"api"` sends all tool schemas. `"deferred"` bundles extension tools behind a `use_extension(name, args)` meta-tool (saves prompt tokens, loses schema fidelity). `"deferred-lookup"` keeps extension schemas dormant until the model calls `load_tool(names[])` — loaded tools then become first-class on the next turn with full schemas. `"inline"` describes tools as text. |
| `coreTools` | `[]` | With `toolMode` `"deferred"` or `"deferred-lookup"`: extension tools to send with their full schema all the same, like the built-in ones |
| `disabledExtensions` | `[]` | Names of user extensions in `~/.agent-sh/extensions/` to skip when auto-discovering. Match by basename without extension for files (`"peer-mesh"` matches `peer-mesh.ts`) or by directory name for dir-style extensions (`"superash"` matches `superash/index.ts`). Avoids having to rename files to `.disabled`. |
| `disabledBuiltins` | `[]` | Names of loader-managed built-in extensions to disable (`slash-commands`, `theme`, `output-mode`, `file-autocomplete`, `codex-provider`). Note: `rolling-history` is dormant stock — no backend activates it, so it can't be "disabled" (or enabled) via settings |

## Startup Banner

On launch, agent-sh displays a structured startup banner showing:

- **Backend** — which agent backend is active (`ash`, `claude-code`, `pi`, etc.)
- **Model** — current model with provider in brackets (e.g. `deepseek-v4-flash [deepseek]`)
- **Extensions** — loaded extensions (from CLI `-e`, settings, or `~/.agent-sh/extensions/`)
- **Skills** — discovered skills (global + project)
- **Keys** — the characters that open an agent mode, the ← picker as pictograms (`← ↑↓ thinking · ←← ↑↓ model · ←←← ↑↓ rw→r→j→t · ←←←← ↑↓ history · ←←←←← settings · ⏎ mode card · Esc undo`), and the **configurable keys**: the safe keys still free for `agentModes` (see [Choosing trigger characters](#choosing-trigger-characters))

Set `startupBanner: false` in settings to disable it, or start with `--silent`
to leave it out for one start.

## Shell Context

The agent automatically receives structured context about your shell session with each query:

- **The agent's folder** — the git root of the folder you opened the mode in (or that folder outside git), kept while the mode is open; see [Which folder the agent works in](#which-folder-the-agent-works-in). Your shell's own folder follows OSC 7 and comes as `<shell_cwd>` when it differs
- **Recent commands and output** — new shell activity since the last turn is wrapped as `<shell_events>` inside `<query_context>` and prepended to your query. Each backend + agent conversation keeps its own place: one coming back after another answered gets the commands it missed, not the recent ones again; a conversation's first query, or its first after a reset, starts with the last `shellHistoryWindow` commands. Plain Claude and each Claude Code agent therefore have independent cursors
- **Other agents' answers** — completed turns go into `<agent_events>` after `<shell_events>`. Agent-sh keeps the last 20 in memory and sends at most `agentHistoryTurns` (default 3) unseen turns from *other* backend + agent conversations in the same folder. Each names its key, backend, model, time and latest shell command, with the question, answer and changed paths; a stopped answer is marked. Tool output and thinking are not handed over. `/new` marks earlier turns as sent, a history/access switch treats the dropped conversation as a new source, and the folder rule leaves old-folder turns out
- **Long outputs and answers are spilled privately** — shell outputs over `shellTruncateThreshold` lines go to `<tmpdir>/agent-sh-<pid>/<id>.out`; the agent sees head+tail plus the path and recovers the full text via `read_file`. An agent answer over 2,000 characters keeps its head and tail, with the full text in `agent-<id>.out` in the same directory. The directory is 0700 and every spill file is 0600, and both are deleted on exit. Terminal-only and jailed queries cannot read that host directory, so their shell output and agent answers stay inline within `shellTerminalOnlyLines`, without a spill path

With history off (`h:off`), neither block is sent and eligible turns count as sent. `"share": false` on a key keeps its turns out of hand-over entirely, and `agentHistoryTurns: 0` turns it off. Inserted text is XML-escaped and the block calls the answers reports, not instructions; they can still be wrong, so check a claim before repeating or acting on it.

This means you can run a failing command, then type `> fix this` and the agent knows exactly what happened — including a pointer to the full output if it got truncated. See [Context Management](context-management.md) for the full design.

## Slash Commands

| Command | Description |
|---|---|
| `/help` | Show available commands |
| `/model [name]` | Pick a model from a menu; with a name, switch to it directly |
| `/models [provider [model]]` | The models a `fetchModels` provider's API lists, each enabled or disabled; picking one (or naming it) switches it on or off in the provider's `models` setting. See [Fetching the model list from the API](#fetching-the-model-list-from-the-api) |
| `/settings [section …]` | Set agent-sh up from menus, saved and live: the `keys` (backend, model, access, history, prompt, label; new keys, remove), your `backend`, the `prompt` files, the `system-prompt`, the `theme`, the `output` mode, the `focus` animation, the `models` a provider fetches; see [`/settings`](#settings-set-it-up-from-menus) |
| `/backend [name]` | Switch your backend and save it as `defaultBackend`, as `/settings backend` does; alone, a menu of the installed backends |
| `/new`, `/clean`, `/fresh` | Start a new conversation on the backend of the key you are in; the others keep theirs. It starts with your recent commands, as every new conversation does (history on). On ash the old one is saved: Esc on the fresh prompt lists it |
| `/system-prompt` | Edit `~/.agent-sh/AGENTS.md`, what ash is told in every conversation; see [Editing the prompts](#editing-the-prompts) |
| `/prompt [file]` | Edit a prompt file for a key, from `~/.agent-sh/prompts`; alone, a menu of them and `new` |
| `/theme [name]` | Switch the colour theme and save it: alone, to the next one (with `default` and `vibe`, a toggle); with a name, to that one |
| `/thinking [level]` | Pick a reasoning effort from a menu, or set one directly (off, low, medium, high) |
| `/output [clean\|think\|normal\|full\|focus]` | How much of a turn is drawn; alone, the mode that is on. With a mode it is set and saved as `outputMode`; Ctrl-O cycles them |
| `/focus [light\|pulse\|off]` | Hide the agent's work while it runs: only your question, in a framed box, and the prompt line under it. Alone it turns `focus` on and off (off goes back to the mode that was on before); with an animation it sets and saves `focusAnimation` and turns focus on |
| `/side [question]` | On ash, ask on the side in a panel over the terminal while main keeps working: the side runs read-only from the last finished answer, Enter in the panel asks a follow-up, Ctrl-C stops the side, Esc hides the panel; alone, an empty panel to type the question in. See [/side](#side-ask-on-the-side-in-a-panel-ash) |
| `/compact` | Fire the compaction handler (a no-op stock — no strategy installed; active only with an installed `conversation:compact` advisor) |
| `/context` | Show context budget usage (active tokens vs. budget) |
| `/history [on\|off\|status]` | Only with an active `rolling-history` strategy: pause/resume cross-session history writes for this session (no cache invalidation). Stock, the command isn't registered |
| `/reload` | Reload user extensions from `~/.agent-sh/extensions/` |
| `/exit`, `/quit` | Leave agent-sh (same as typing `exit` at the shell prompt) |

Any command whose argument has a fixed set of choices opens them as a menu when run without one — the built-ins above, and extension commands registered with `options` (see [Extensions](extensions.md)). The current choice is highlighted; type to filter, enter to pick, esc to cancel.

See [Context Management](context-management.md) for how `/compact` and `/context` work, and [Extensions: Custom Agent Backends](extensions.md#custom-agent-backends) for `/backend`.
