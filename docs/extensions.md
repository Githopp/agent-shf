# Extensions

An extension is a module that exports a default (or named `activate`) function. It receives a context object with access to all core services — no runtime imports needed; you only need the type for TS authoring.

```typescript
import type { ExtensionContext } from "agent-sh/types";

export default function activate(ctx: ExtensionContext) {
  const { bus } = ctx;

  bus.on("agent:response-done", (e) => {
    console.log(`Agent responded with ${e.response.length} chars`);
  });
}
```

`ExtensionContext` is the friendly default — host surfaces (`ctx.agent`, `ctx.shell`) are optional and you guard with `?.` when you use them. For more explicit host requirements, type as `AgentContext`, `ShellContext`, or `AgentContext & ShellContext` (see [ExtensionContext API](#extensioncontext-api) below).

## Loading Extensions

Extensions are loaded from three sources (in order, deduplicated):

**CLI flag** (`-e` / `--extensions`):
```bash
agent-sh -e my-ext-package -e ./local-ext.ts
agent-sh -e my-ext-package,another-package   # comma-separated also works

# from a repo checkout in dev:
npm start -- -e my-ext-package -e ./local-ext.ts
```

**Settings file** (`~/.agent-sh/settings.json`):
```json
{
  "extensions": [
    "my-published-extension",
    "./relative/path/to/ext.ts"
  ]
}
```

**Extensions directory** (`~/.agent-sh/extensions/`):
```
~/.agent-sh/extensions/
├── my-extension.ts          # loaded directly
├── another.js               # JS works too
└── complex-extension/       # directory with index.{js,mjs,ts,tsx,mts}
    └── index.ts
```

TypeScript and JavaScript are both supported (`.ts`, `.tsx`, `.mts`, `.js`, `.mjs`). TS is transpiled at runtime via tsx. Bare names resolve as npm packages via Node's standard module resolution. Errors in extension loading are non-fatal.

The `agent-sh install` subcommand populates this directory from bundled examples or local paths:

```bash
agent-sh install pi-bridge          # copy bundled examples/extensions/pi-bridge/
agent-sh install ./my-local-ext     # copy from a local path
agent-sh install --force <name>     # overwrite an existing target
agent-sh uninstall <name>           # remove
agent-sh list                       # show all loadable extensions (extensions dir + settings.json)
```

For directory-style extensions with declared dependencies, `install` runs `npm install` in the target automatically.

### Single-file vs directory

The two layouts have different contracts, not just different ergonomics:

- **Single-file `.ts`** lives bare in `~/.agent-sh/extensions/`. No `package.json`, no `npm install`. Runtime resolution walks up from that path looking for `node_modules/`, and on a fresh user there's nothing to find. So a single-file extension can only use `ctx` and **type-only** imports (`import type { AgentContext } from "agent-sh/types"`) — these are erased by tsx before execution. A *runtime* `import { foo } from "agent-sh/bar"` throws `Cannot find module` at load. Extensions are ES modules: agent-sh keeps a `{ "type": "module" }` `package.json` in `~/.agent-sh/extensions/` (created if missing, never overwritten), so a CommonJS single-file extension there must be named `.cjs`.
- **Directory extension** ships with its own `package.json` declaring `agent-sh` (and any other runtime deps). `install` runs `npm install`, so bare imports resolve normally. Use this layout whenever you need runtime utilities the ctx surface doesn't provide.

Decision rule: if everything you need is on `ctx` (and the surfaces that hang off it — `ctx.agent.*`, `ctx.shell.*`, `ctx.call(...)`), stay single-file. If you find yourself reaching for `agent-sh/utils/*` or `agent-sh/agent/*` at runtime, either there's a missing ctx primitive worth adding, or you should promote the extension to a directory layout.

## ExtensionContext API

The context is layered: substrate primitives + slash-command registration at the top, host-specific surfaces nested under `ctx.agent` and `ctx.shell`. Both nested surfaces are **optional** — they're attached by their hosts during activation, and headless backends (ACP server, bridges) may skip a host's activation entirely:

```ts
type ExtensionContext = CoreContext & {
  registerCommand: ...;
  adviseCommand: ...;
  agent?: AgentSurface;   // attached by agent host
  shell?: ShellSurface;   // attached by shell host
};
```

That gives extension authors a choice depending on how defensive they want to be:

| Context type | What it guarantees | Use when |
|---|---|---|
| `CoreContext` | substrate only | Pure bus / handler extensions; works under any backend |
| `AgentContext` | substrate + `agent` (required) | Need tools / LLM / instructions; won't load under no-agent bridges |
| `ShellContext` | substrate + `shell` (required) | Need compositor / palette / transforms; won't load under headless |
| `AgentContext & ShellContext` | substrate + both (required) | Need both surfaces; lets you skip `?.` guards |
| `ExtensionContext` | substrate + both (optional) | Defensive code that adapts to whatever's available; requires `?.` guards on `ctx.agent` / `ctx.shell` |

Picking a narrower type makes host requirements explicit. Under a mismatch (extension typed `AgentContext` loaded under a no-agent bridge), accessing `ctx.agent.foo` produces a real `TypeError` instead of a silent no-op — loud, debuggable failure.

### Substrate (top-level — always present)

| Property | Type | Description |
|---|---|---|
| `bus` | `EventBus` | Subscribe to events, emit events, register pipe handlers |
| `instanceId` | `string` | Stable per-instance identifier (4-char hex) |
| `quit` | `() => void` | Exit agent-sh |
| `getExtensionSettings` | `(namespace, defaults) => T` | Read extension settings from `~/.agent-sh/settings.json` |
| `getStoragePath` | `(namespace) => string` | Get (and lazily create) a per-extension storage directory under `~/.agent-sh/<namespace>/` |
| `define` | `(name, fn) => void` | Register a named handler |
| `advise` | `(name, wrapper) => () => void` | Wrap a named handler (receives `next` + args). Returns an `unadvise()` function. |
| `call` | `(name, ...args) => any` | Call a named handler |
| `list` | `() => string[]` | Names of all registered handlers (for diagnostic/introspection use) |
| `onDispose` | `(fn: () => void) => void` | Register a teardown callback fired on `/reload` |
| `registerCommand` | `(name, description, handler, opts?) => void` | Register a slash command (e.g. `/mycommand`). Frontend-agnostic — any consumer (TUI input parser, ACP message handler) can dispatch. `opts.options` — `() => { value, label?, description?, active? }[]` — lists the argument's choices: run without an argument, the command opens a menu over them (the `active` one highlighted), and they feed argument autocomplete. |
| `adviseCommand` | `(name, advisor) => () => void` | Wrap an already-registered command's handler |

### `ctx.agent` — agent host surface

Attached by `activateAgent(ctx)` (called from `src/cli/index.ts` and from library hosts). `ctx.agent` is present whenever the ash agent host has been activated, regardless of which backend is currently active. Bridges (claude-code, pi, ACP agents) coexist as alternate backends and still see `ctx.agent`; they simply don't drive AgentLoop.

| Property | Type | Description |
|---|---|---|
| `llm` | `LlmInterface` | Backend-agnostic LLM facade — `llm.ask({query, system?, maxTokens?})` for one-shot, `llm.session({system?}).send(msg)` for multi-turn, `llm.available` to check |
| `providers` | `{ register, unregister, configure }` | Register/unregister provider catalogs (id, apiKey, baseURL, defaultModel, models, supportsReasoningEffort, noAuth); `configure` sets provider-specific hooks (reasoning params). See [Providers](#custom-providers) below |
| `registerTool` | `(tool: ToolDefinition) => void` | Register a tool with the active agent backend. See [Internal Agent: Tool interface](agent.md#tool-interface) |
| `unregisterTool` | `(name: string) => void` | Remove a previously registered tool |
| `adviseTool` | `(name, advisor) => () => void` | Wrap a tool's execute function (gating, logging, transforms) |
| `adviseToolSchema` | `(name, advisor) => () => void` | Wrap a tool's LLM-facing description/parameters |
| `getTools` | `() => ToolDefinition[]` | Get all registered tools |
| `registerInstruction` | `(name, text) => void` | Inject a named instruction block into the system prompt |
| `removeInstruction` | `(name) => void` | Remove a named instruction block |
| `adviseInstruction` | `(name, advisor) => () => void` | Wrap an instruction's text |
| `registerSkill` | `(name, description, filePath) => void` | Register a skill — on-demand reference material the agent can invoke |
| `removeSkill` | `(name) => void` | Remove a registered skill |
| `adviseSkill` | `(name, advisor) => () => void` | Wrap a skill's LLM-facing view |
| `registerContextProducer` | `(name, () => string \| null, opts?: { mode? }) => () => void` | Contribute a per-turn signal. `mode: "per-request"` (default) — fires every LLM call, ephemerally wrapped on the trailing message in `<dynamic_context>`. `mode: "per-query"` — fires once per user query, frozen into the user message in `<query_context>`. Return `null` to skip. Returns a dispose fn. |

### `ctx.shell` — shell host surface

Attached by the TUI shell frontend (`registerShellHandlers`). Headless backends leave `ctx.shell` undefined.

| Property | Type | Description |
|---|---|---|
| `compositor` | `Compositor` | Routes named render streams to terminal surfaces. Frontends set defaults during activation; extensions can `redirect()` to capture output. See [TUI Composition](tui-composition.md) |
| `setPalette` | `(overrides) => void` | Override color palette slots for theming |
| `createBlockTransform` | `(opts) => void` | Register an inline delimiter transform (e.g. `$$...$$`) |
| `createFencedBlockTransform` | `(opts) => void` | Register a fenced block transform (e.g. ` ```lang...``` `) |
| `adviseInputMode` | `(id, advisor) => () => void` | Wrap an input mode's `onSubmit` |
| `createRemoteSession` | `(opts: RemoteSessionOptions) => RemoteSession` | Create a remote session that routes agent output to a surface. See [Remote Sessions](#remote-sessions) |

## Extension Settings

Extensions read user-configurable settings from `~/.agent-sh/settings.json`, namespaced under the extension name:

```typescript
export default function activate(ctx) {
  const config = ctx.getExtensionSettings("my-extension", {
    maxItems: 10,
    color: "blue",
  });
  // config.maxItems, config.color — typed, merged with user overrides
}
```

Users configure in `~/.agent-sh/settings.json`:
```json
{
  "my-extension": { "maxItems": 50, "color": "red" }
}
```

### Settings sections

An extension can add a section to `/settings`, so its setting can be picked
from a menu next to the built-in ones (`keys`, `backend`, `theme`, `output`,
`focus`, `models`). Emit `settings:register-section` with:

| Field | Type | Description |
|---|---|---|
| `name` | `string` | The word after `/settings`: lowercase, no spaces |
| `description` | `() => string` | Its row in `/settings`: the value now, and what it sets |
| `menu` | `(words: string[]) => CommandOption[]` | The choices for the next word, given the words after the section's name (`[]` for the first). Empty when nothing more is chosen: the command then runs |
| `handler` | `(args: string) => void \| Promise<void>` | Runs with the words after the section's name; with none it should say what is set now |
| `order` | `number?` | Where its row goes, lowest first (default 100; the built-ins use 10–60) |

```typescript
export default function activate(ctx) {
  let volume = ctx.getExtensionSettings("my-extension", { volume: "loud" }).volume;
  ctx.bus.emit("settings:register-section", {
    name: "volume",
    description: () => `${volume} — how loud it is`,
    menu: (words) => words.length > 0 ? [] : ["quiet", "loud"].map((v) => ({ value: v, active: v === volume })),
    handler: (args) => {
      if (!args) return ctx.bus.emit("ui:info", { message: `Volume: ${volume}` });
      volume = args;
      // save it here, e.g. with updateSettings
    },
  });
}
```

A section registered again by name replaces the old one;
`settings:unregister-section` (`{ name }`) takes it away. In the shell each
level of `menu` opens as a menu and completes as you type; in frontends with
a `ui:select` handler each level is a pick.

## Event Bus

The bus has three patterns. The key difference: **`on`/`emit` is fire-and-forget** (listeners can't change anything), while **`onPipe`/`emitPipe` is a transform chain** (each listener modifies the payload for the next).

### `on` / `emit` — Notifications

Broadcast an event. Listeners react but can't affect the payload or the emitter. Use this for logging, UI updates, and side effects.

```typescript
// Emitter doesn't care what listeners do
bus.emit("ui:info", { message: "Operation completed" });

// Listener reacts but can't change the event
bus.on("shell:command-done", ({ command, output, exitCode }) => {
  if (exitCode !== 0) bus.emit("ui:suggestion", { text: "Command failed" });
});
```

### `onPipe` / `emitPipe` — Synchronous Transform Chain

Each listener receives the payload, **returns a modified version**, and that becomes the input for the next listener. The emitter gets back the final result. Use this when you need extensions to intercept or transform data.

```typescript
// Emitter sends a payload through the chain and reads the result.
// `agent:terminal-intercept` is emitted by the `bash` tool before
// execution — extensions can short-circuit specific commands with
// virtual output and skip the subprocess. No built-in extension uses
// this today; it's a general hook for custom virtual commands.
const result = bus.emitPipe("agent:terminal-intercept", {
  command, cwd, intercepted: false, output: "",
});
if (result.intercepted) return result.output;  // an extension handled it

// Listener transforms the payload (or returns it unchanged to pass through)
bus.onPipe("agent:terminal-intercept", (payload) => {
  if (payload.command !== "my-tool") return payload;  // not mine, pass through
  return { ...payload, intercepted: true, output: "custom output" };
});
```

Another common use — multiple extensions enriching a payload:
```typescript
// Each extension appends its own completions
bus.onPipe("autocomplete:request", (payload) => {
  return { ...payload, items: [...payload.items, { name: "/greet", description: "Say hello" }] };
});
```

### `onPipeAsync` / `emitPipeAsync` — Async Transform Chain

Same as `onPipe` but listeners can be async. Also notifies regular `on` listeners first (so UI can prepare before async work starts). Use this for transforms that need I/O — shell execution, network calls, context-compaction handlers.

```typescript
// Example: the shell-exec request pipe lets extensions intercept commands
// the agent wants to run in the user's PTY.
bus.onPipeAsync("shell:exec-request", async (payload) => {
  const result = await runInPty(payload.command);
  return { ...payload, output: result.output, exitCode: result.exitCode };
});
```

### `emitTransform` — Pipe Then Notify

A convenience combo: runs the payload through the `onPipe` transform chain, then emits the result to regular `on` listeners. This is the standard way to emit content that should be both transformable and renderable.

```typescript
// Without emitTransform (two steps):
const transformed = bus.emitPipe("agent:response-chunk", { blocks });
bus.emit("agent:response-chunk", transformed);

// With emitTransform (same thing, one call):
bus.emitTransform("agent:response-chunk", { blocks });
```

This is how agent backends emit response chunks — extensions get a chance to transform the content (e.g. LaTeX → image) before the renderer sees it.

## Custom Agent Backends

An extension can provide an agent backend — the component that receives queries and produces responses. The built-in `ash` backend (registered from `src/agent/index.ts` via `activateAgent`) uses an OpenAI-compatible API with tool calling and constructs its AgentLoop lazily when `start()` runs. The core owns the backend registry — every backend, including ash, registers by emitting `agent:register-backend`, and `core.activateBackend(name?)` picks one to start. You can add alternatives: a local model, a proprietary agent service, a deterministic script, or a test stub.

### How it works

During `activate()`, emit `agent:register-backend` to register your backend. Multiple backends can coexist; the user switches between them with `/backend`. Set `defaultBackend` in settings to control which activates on startup.

Here's a minimal working backend:

```typescript
import type { ExtensionContext } from "agent-sh/types";

export default function activate({ bus }: ExtensionContext): void {
  // 1. Register — claims the backend role before activateBackend() runs
  bus.emit("agent:register-backend", {
    name: "echo",
    kill: () => {},
  });

  // 2. Handle queries — listen for submits, emit the response protocol
  bus.on("agent:submit", ({ query }) => {
    bus.emit("agent:processing-start", {});
    bus.emit("agent:query", { query });

    // Use emitTransform so the content pipeline processes response chunks
    bus.emitTransform("agent:response-chunk", {
      blocks: [{ type: "text", text: `Echo: ${query}\n` }],
    });

    bus.emitTransform("agent:response-done", {
      response: `Echo: ${query}`,
    });

    bus.emit("agent:processing-done", {});
  });

  // 3. Identify yourself (shown in the TUI prompt)
  bus.emit("agent:info", { name: "echo-backend", version: "1.0.0" });
}
```

### Capabilities and the jail

A mode's restrictions reach a backend only if it declares that it enforces them; a query needing one it does not declare goes to ash instead, never runs unrestricted. The one other capability, `agent` (runs a query as a named agent, listed by the backend's `agents()`), is refused rather than sent to ash:

```typescript
bus.emit("agent:register-backend", {
  name: "my-agent",
  capabilities: { readOnly: false, terminalOnly: false, systemPrompt: true, get jail() { return jailAvailable(); } },
  kill: () => {},
});
```

A getter is read each time a query is routed, so `jail` can say whether the host can build one here (`call("sandbox:jail-status")` → `{ available, web }`). A backend that runs its own tools holds a jail by starting its whole process in one:

- `call("sandbox:jail-spawn", { argv, cwd, env, extraEnv?, harness?, jail, readOnlyProject?, own?, support? })` returns `{ file, args, env, check(), done() }` (or `{ error }`): spawn `file` with `args` and `env`. `harness` names the backend's own files to keep (`claude-code`, `pi`, `vibe`; another name gets an empty home), `own` adds writable folders of its own, `support` read-only paths it needs (its own install, when under your home). `check().note` after a turn and `done().note` when the process ends say what the jail moved or refused.
- `call("sandbox:jail-instructions", { cwd, jail, readOnlyProject?, harness?, shell?, suggest? })` returns `{ text, web }`: what to tell the agent about its jail.

A jail is fixed when the process starts: a submit with other jail options (or none) means a restart. See the claude-code, ACP and pi bridges.

### Event protocol

A backend listens for input events and emits output events. The TUI and all extensions only see bus events — they don't know or care which backend is active.

**Input events** (listen with `bus.on`):

| Event | Payload | Description |
|---|---|---|
| `agent:submit` | `{ query, images?, readOnly?, terminalOnly?, jail?, systemPrompt?, thinking?, agent?, key? }` | User submitted a query. `readOnly` restricts the run to non-mutating tools and, where available, an OS read-only shell sandbox; `jail` asks for a jailed run (`true` or the jail's options), and with `readOnly` gives the options of the jail a backend may hold read-only with. `thinking` is a level for this run only, `agent` the agent it runs as, `key` the mode's key it was typed in. An agent mode only sends a backend what its `capabilities` declare (above) |
| `agent:steer` | `{ text, images?, id? }` | Message for the turn already running — injected before its next set of tool calls. Falls back to `agent:submit` when idle. Re-sending a pending `id` edits that message in place. Backends that can't inject mid-turn may treat it as a queued query |
| `agent:steer-cancel` | `{ id? }` | Drop the pending steering message with this `id`, or the most recent one when `id` is omitted |
| `agent:cancel-request` | `{ silent? }` | User requested cancellation |
| `agent:reset-session` | `{}` | User issued reset — clear conversation state |

**Output events** (emit in this order for each query):

| Step | Event | Payload | Notes |
|---|---|---|---|
| 1 | `agent:processing-start` | `{}` | Starts spinner in TUI |
| 2 | `agent:query` | `{ query }` | Echoes the query for display |
| 3 | `agent:response-chunk` | `{ blocks: ContentBlock[] }` | Use `emitTransform` so content pipeline runs. Emit 0+ times |
| 4 | `agent:response-done` | `{ response }` | Full response text |
| 5 | `agent:processing-done` | `{}` | Stops spinner, returns control to prompt |

Steering acknowledgements (ash emits these; a frontend renders its queue from them):
`agent:steer-queued` `{ text, id?, depth }`, `agent:steer-consumed` `{ text, id?, depth }` — followed by a normal
`agent:query` for the injected message — and `agent:steer-dropped` `{ texts, ids?, reason }` when the user
unqueues one or the turn is cancelled.

**Optional events** for richer backends:

| Event | Payload | When |
|---|---|---|
| `agent:thinking-chunk` | `{ text }` | Reasoning tokens (e.g. DeepSeek-r1) |
| `agent:tool-batch` | `{ groups: [{ kind, tools: [{ name, displayDetail? }] }] }` | Before tool execution — all tools grouped by kind |
| `agent:tool-started` | `{ title, toolCallId?, kind?, icon?, displayDetail?, locations?, batchIndex?, batchTotal? }` | Tool execution beginning |
| `agent:tool-output-chunk` | `{ chunk }` | Streamed tool output |
| `agent:tool-completed` | `{ toolCallId?, exitCode, kind?, resultDisplay? }` | Tool execution finished |
| `agent:error` | `{ message }` | Error during processing |
| `agent:usage` | `{ prompt_tokens, completion_tokens, total_tokens }` | Token usage stats |

**Run files.** `agent-sh run <file>` defines a `run:config` handler before loading extensions; it returns the file's `export const config` plus `base` (the file's directory, for relative paths). An extension reads its section while activating (`ctx.list().includes("run:config") && ctx.call("run:config")`). Two pipes let it enforce that section: on `run:checks` (`{ config, problems, handled }`) push the config keys it handles onto `handled` and any unmet requirement onto `problems` (the run then refuses to start); on `run:wrap` (`{ argv, config }`) return a wrapped `argv` (e.g. an OS sandbox) and the CLI re-runs itself inside it, once. The run also refuses to start when a config key is in nobody's `handled` (the CLI's own are `model`, `provider` and `hours`), so a misspelled limit or a section whose extension isn't loaded is never silently ignored.

**Background work.** An extension that keeps work running between turns (e.g. background subagents) reports it through the `agent:pending-work` pipe (`{ count }`; add your in-flight count) and emits `agent:pending-work-changed` when that count may have changed. `agent-sh -p` exits only once no turn is running and the count is 0, so a result that starts another turn is still handled.

The `agent:tool-batch` event lets the TUI prepare group headers before tools execute. `agent:tool-started` now carries display metadata (`icon`, `displayDetail` from `formatCall()`, batch position). `agent:tool-completed` includes a `resultDisplay` (from `formatResult()`) with an optional `summary` string and structured `body`.

### Switching backends at runtime

Multiple backends can be registered at the same time. Use the `/backend` command (or `/settings backend`) to list and switch between them:

```
/backend              # a menu of the registered backends (yours marked)
/backend claude-code  # switch to the claude-code backend
/backend ash          # switch back to the built-in backend
```

Switching deactivates the current backend (`kill()`) and activates the new one (`start()`).

### Default backend

By default, the built-in `"ash"` backend activates (registered from `src/agent/index.ts` via `activateAgent`, which the CLI calls before loading built-ins). To make an extension backend the default, set `defaultBackend` in `~/.agent-sh/settings.json`:

```json
{
  "extensions": ["./my-bridge.ts"],
  "defaultBackend": "claude-code"
}
```

On startup, `activateBackend()` checks this setting and activates the named backend if it was registered. If the named backend isn't found, it falls back to the first registered backend.

For a one-off override that doesn't persist, pass `--backend <name>` on the command line:

```bash
agent-sh --backend pi    # launches pi this session, settings unchanged
```

Unlike `defaultBackend`, the CLI flag is strict: if the named backend isn't registered, agent-sh errors out with a hint pointing at `agent-sh install <bridge>` rather than silently falling back.

To run a bridge-only setup, set `defaultBackend` to the bridge — ash registers itself but won't activate unless it's chosen:
```json
{
  "extensions": ["./my-bridge.ts"],
  "defaultBackend": "claude-code"
}
```

### Registration timing

Built-in extensions load first (via a declarative manifest), then user extensions, then `activateBackend()` runs. This is what makes `defaultBackend` work — by the time the core decides which backend to activate, all extensions have registered theirs.

### Real-world bridges

The echo-backend shows the protocol. The `examples/extensions/` directory has three production bridges that wire real coding agents into agent-sh. All are **pure protocol translators** — they map the external agent's events to agent-sh's bus events, and that's it. None bundle any tools of their own; each external agent uses its own built-in tools as-is.

PTY-access tools (`terminal_read`, `terminal_keys`, `user_shell`) are deliberately *not* part of a bridge's job. They're opt-in capabilities that live in their own extensions, registered per backend in that backend's tool format. Keeping this separation means bridges stay narrow and composable.

#### Claude Code Bridge (`claude-code-bridge/`)

Runs the [Claude Code](https://docs.anthropic.com/en/docs/claude-code) you have installed, one process per query: `claude -p`, spoken to in stream-json (JSON lines) over its stdin and stdout. Claude Code handles model selection, tool execution, and permissions — agent-sh provides the shell and TUI.

```bash
agent-sh install claude-code-bridge   # copies it; the bridge has no npm dependencies
# Requires: claude itself, on PATH or named by claude-code.executable in settings.json,
# logged in (claude login) or with ANTHROPIC_API_KEY in the environment
```

**How it works:**

1. **Registers as backend** via `agent:register-backend`
2. **On each `agent:submit`**, starts `claude` in the agent's folder with the flags the query's mode asks for (allowed tools, permission mode, system prompt, `--resume` for the conversation so far) and writes the user's prompt to its stdin. Claude Code's own tools (`Read`, `Edit`, `Write`, `Bash`, `Glob`, `Grep`) handle everything.
3. **Reads its messages line by line** — maps `stream_event` (text/thinking deltas, streamed tool input) and `user` messages (tool results) to agent-sh events (`agent:response-chunk`, `agent:thinking-chunk`, `agent:tool-started`, `agent:tool-completed`); the `result` message ends the turn, and an interrupt (`agent:cancel-request`) is a control message on stdin
4. **Snapshots files before Edit/Write** so it can show a diff (from the host's `diff:compute`) when the tool result comes back, for the TUI's inline diff rendering
5. **Ships two small Node scripts** `claude` runs: `suggest-command-mcp.js`, an MCP server for `suggest_command` (`--mcp-config`), and `restrict-hook.js`, the `PreToolUse` hook of read-only and terminal-only runs (`--settings`)

#### Pi Bridge (`pi-bridge/`)

Runs the [pi](https://github.com/earendil-works/pi-mono) you have installed as a process of its own: `pi --mode rpc`, spoken to in JSON lines over its stdin and stdout. Pi brings its own models, provider settings, session management and tools.

```bash
agent-sh install pi-bridge      # copies it; the bridge has no npm dependencies
# Requires: pi itself, on PATH or named by pi.executable in settings.json
```

**How it works:**

1. **Registers as backend** with an async `start()`, which starts `pi --mode rpc` in the agent's folder (`pi.executable`, else the `pi` on PATH)
2. **Speaks pi's RPC protocol** — prompts and commands go in by id; pi's session events come back and map to agent-sh events:
   - `message_update` → `agent:response-chunk` or `agent:thinking-chunk`
   - `tool_execution_start/update/end` → `agent:tool-started`, `agent:tool-output-chunk`, `agent:tool-completed`
   - `agent_end` → `agent:response-done`; `agent_settled` → `agent:processing-done`
3. **One process per folder and jail** — another folder starts a new pi with a new conversation; a change of jail restarts it in the same folder, its session file carried over (`--session`)
4. **Adds one pi extension** (`-e rpc-extension.js`) for what agent-sh's modes ask for: the mode's system prompt, the jail's notes, and `suggest_command`

#### Adding PTY access to a bridge

None of the bridges bundle PTY tools. If you want the external agent to observe or mutate the user's live terminal, write a companion extension that registers tools in the target SDK's tool format:

- **`terminal_read`** — calls `ctx.call("terminal-buffer").readScreen()` and returns the text + cursor + alt-screen state
- **`terminal_keys`** — emits `shell:pty-write` to send keystrokes to the PTY
- **`user_shell`** — emits `shell:exec-request` and awaits the result, for `cd`/`export`/`source`-level state mutation
- **`command-suggest`** — registers `suggest_command`, which emits `shell:queue-command` so the command is typed into the next shell prompt for review

For pi, this is a pi extension loaded by the `pi` you have installed — the bridge passes its own `rpc-extension.js` the same way — registering the tool through pi's `registerTool`. For Claude Code, `claude` takes MCP servers with `--mcp-config` — the bridge passes its own `suggest-command-mcp.js` that way — so the companion is an MCP server, and the bridge (or a fork of it) adds it to that flag.

#### Writing your own bridge

All three bridges follow the same 4-step structure:

1. **Register as backend** — emit `agent:register-backend` with `name`, `start()`, `kill()`
2. **Listen for `agent:submit`** — forward the query to the external agent
3. **Map the agent's events** to agent-sh bus events (response chunks, tool starts/completions, thinking, errors)
4. **Handle cancellation and reset** — wire `agent:cancel-request` and `agent:reset-session`

The difference between the bridges is the shape of what they speak over a child process's stdin and stdout: Claude Code's stream-json messages, one process per query (claude-code), pi's RPC commands and events (pi), or ACP's JSON-RPC (ACP). The translation layer is the same. Keep PTY tools out — they belong in companion extensions.

##### Forwarding query context

Extensions register per-query producers via `ctx.agent.registerContextProducer(name, fn, { mode: "per-query" })` — for example, the `shell-context` built-in contributes a `<shell_events>` block of recent shell activity. The kernel exposes the joined producer output through the `query-context:build` handler. Each backend chooses how to surface that data when forwarding a query — there's no kernel-imposed transport.

For a bridge, the recommended pattern is:

```typescript
bus.on("agent:submit", async ({ query }) => {
  const queryCtx = (ctx.call("query-context:build") as string).trim();
  const enriched = queryCtx
    ? `<query_context>\n${queryCtx}\n</query_context>\n\n${query}`
    : query;
  await externalSdk.send(enriched);
});
```

The wrapping tag is the bridge's call — drop the XML envelope and inline the text if that reads cleaner in the target SDK, or splice into the system prompt instead of the user message. Document what your bridge does so extension authors know what reaches the external agent.

Per-request producers (`mode: "per-request"`) only fire under backends that expose the LLM loop. Bridges that hand off to an external SDK can't fire them, since they don't see iterations — extensions wanting cross-backend reach should prefer `mode: "per-query"`.

## Custom Providers

Providers describe the OpenAI-compatible endpoints the `ash` backend can talk to. The built-ins (openrouter, openai, openai-compatible, deepseek, ollama, zai-coding-plan, opencode) register from `src/agent/providers/`, and `codex` from the codex-provider built-in extension; extensions can register their own — local daemons, hosted gateways, fine-tuned model catalogs — and they show up under `agent-sh auth list` and `/model`.

```typescript
import type { AgentContext } from "agent-sh/types";

export default function activate(ctx: AgentContext): void {
  ctx.agent.providers.register({
    id: "llama-cpp",
    baseURL: "http://localhost:8080/v1",
    defaultModel: "gemma4",
    models: ["gemma4"],
    noAuth: true,
  });
}
```

`ProviderRegistration` fields:

| Field | Description |
|---|---|
| `id` | Provider name (used as the key in settings, `auth`, `/model`) |
| `apiKey` | API key; omit for `noAuth` providers, otherwise resolve via `ctx.call("provider:resolve-api-key", id)` which returns `{ key, source }` (settings → keys.json → env) |
| `baseURL` | OpenAI-compatible base URL |
| `defaultModel` | Selected by default when this provider is active |
| `models` | Catalog. Either `string[]` or `Array<{ id, contextWindow?, reasoning?, echoReasoning?, reasoningLevels? }>` for per-model capabilities |
| `reasoningLevels` | Thinking levels every model accepts unless it lists its own; `/thinking` offers only these |
| `supportsReasoningEffort` | Whether `/thinking` levels apply to this provider |
| `noAuth` | `true` for local daemons that don't require an API key — appears as "(no auth required)" in `auth list` |
| `loading` | A promise, while `models` is still being fetched; it settles after the re-register that brings the list. The start waits for it (5 seconds at most) when ash would have no model without it |

Settings overlay registered providers: `providers.<id>.apiKey/baseURL/defaultModel/models` in `~/.agent-sh/settings.json` wins over the extension's payload, so users can pin keys, endpoints, and per-model overrides (object entries in `models`) without touching extension code.

Re-register to refresh (e.g. after fetching a catalog asynchronously); listeners are notified via `agent:providers:changed` and `agent:models-changed`. To configure provider hooks like custom reasoning-effort encoding, use `ctx.agent.providers.configure(id, { reasoningParams })`.

## Named Handlers (Advice System)

The event bus transforms *data flowing through events*. Named handlers are different — they let you wrap *function calls*. Think of `define`/`advise`/`call` as a named function registry where any extension can intercept any function.

**`define`** registers a named function. **`call`** invokes it. **`advise`** wraps it — your wrapper receives `next` (the previous implementation) and decides whether to call it, like middleware.

```typescript
// Built-in: tui-renderer defines the default code block handler
ctx.define("render:code-block", (language, code, width) => {
  syntaxHighlight(language, code, width);
});

// Your extension wraps it
ctx.advise("render:code-block", (next, language, code, width) => {
  if (language === "mermaid") return renderMermaid(code);  // handle it yourself
  return next(language, code, width);                      // otherwise pass through
});

// Somewhere in the system, the handler is invoked
ctx.call("render:code-block", "python", codeString, 80);
```

Multiple advisors chain — each wraps the last. First advisor to not call `next` wins.

### When to use `advise` vs `onPipe`

- **`onPipe`**: you want to transform *data* as it flows through the system (autocomplete items, response chunks, intercepted commands). You get a payload, return a modified payload.
- **`advise`**: you want to replace *behavior* — how a code block renders, how an image displays. You get `next` and decide whether to call the original implementation or substitute your own.

Handlers are reserved for **high-power use cases** where multiple independent extensions need to compose behavior on the same operation. Simple read/write access to internals is exposed as direct methods on `ExtensionContext` instead.

### Built-in handlers

#### Core handlers

Defined by `createCore()` before any extension loads, so every host has them:

| Handler | Signature | Description |
|---|---|---|
| `cwd` | `() → string` | The folder the agent works in. The `shell-context` built-in advises it with the agent's folder: the git root of the folder the mode opened in, or that folder outside git, which a later `cd` does not move. Without the built-in: `process.cwd()`. |
| `diff:compute` | `(oldText: string \| null, newText: string) → DiffResult` | Line-level diff of two texts (`oldText` null: a new file): `{ hunks, added, removed, isIdentical, isNewFile }`, a hunk being `{ lines }` and a line `{ type: "context" \| "added" \| "removed", oldNo, newNo, text }` — the type `render:result-body` draws diffs from. For extensions without their own copy of agent-sh. |

#### Agent loop handlers

These are registered by AgentLoop (constructed when the ash backend's `start()` runs) and let other extensions shape what the LLM sees and how tools execute. They are only available when the ash backend is active.

| Handler | Signature | Description |
|---|---|---|
| `system-prompt:build` | `() → string` | Assemble the system prompt. Advise to append identity blocks, memory files, learned lessons, etc. Called once per query (again after a compaction or when the agent's folder changes), not for every LLM call; keep the output the same between queries, or the provider's prompt cache is lost. |
| `dynamic-context:build` | `() → string` | Per-request signal block. Fires on every LLM call (including each tool-loop iteration). Output is wrapped in `<dynamic_context>` and ephemerally prepended to the trailing message at request time. Default: `""`. Advisors append; extensions usually go through `ctx.agent.registerContextProducer(name, fn)` instead of advising directly. |
| `query-context:build` | `() → string` | Per-query signal block. Fires once at user-query start in `handleQuery`. Output is wrapped in `<query_context>` and frozen into the user message. Built-in: an advisor that emits `<shell_events>` from the shell-event cursor. Default: `""`. Reach via `ctx.agent.registerContextProducer(name, fn, { mode: "per-query" })`. |
| `conversation:prepare` | `(messages[]) → messages[]` | Transform the full message array before it's sent to the LLM. Default: pass through. |
| `conversation:compact` | `({target, keepRecent, force, strategy}) → { before, after, evictedCount } \| null` | Compaction strategy (returns null when nothing is compacted). Default: only the explicit `strategy` kinds `rewind` and `replace`; for auto-compaction and `/compact` it returns null, so stock nothing is compacted. Advise it to install a strategy (evicting old turns, topic pinning, LLM summarization). |
| `conversation:get-messages` | `() → messages[]` | Read the current in-memory messages array. Used by compaction advisors to compute a replacement. |
| `conversation:replace-messages` | `(messages[]) → void` | Install a replacement messages array. The corresponding mutate-side of the compaction pattern. |
| `conversation:estimate-tokens` | `() → number` | Local chars/4 estimate of the conversation size. |
| `conversation:estimate-prompt-tokens` | `() → number` | API-grounded estimate (last `prompt_tokens` + local delta since). Used by the auto-compact trigger. |
| `conversation:inject-note` | `(text) → void` | Inject a `role:"user"` note mid-loop — how extensions deliver async results (subagent output, peer messages) into the next iteration. |
| `tool:execute` | `(ctx) → ToolResult` | Wrap the full tool lifecycle: permission → execute → emit events. |

**`dynamic-context:build`** — Each advisor appends its own context. Multiple extensions compose independently:

```typescript
// Add git context to every query
ctx.advise("dynamic-context:build", (next) => {
  const base = next();
  const branch = execSync("git branch --show-current").toString().trim();
  return base + `\nGit branch: ${branch}`;
});
```

**`conversation:prepare`** — Full control over the message array the LLM receives. The default passes messages through unchanged. Extensions can implement compaction, summarization, filtering, sliding window, or any other strategy:

```typescript
// Keep only the last 20 messages to save tokens
ctx.advise("conversation:prepare", (next, messages) => {
  const prepared = next(messages);
  if (prepared.length > 23) { // 3 prefix messages + 20 conversation
    return [...prepared.slice(0, 3), ...prepared.slice(-20)];
  }
  return prepared;
});
```

**`tool:execute`** — Wraps every tool call. The `ctx` argument contains `{ name, id, args, tool, onChunk }`. Use cases: blocking tools, logging, custom permission policies, output redaction.

```typescript
// Safe mode — block all file-modifying tools
ctx.advise("tool:execute", async (next, ctx) => {
  if (ctx.tool.modifiesFiles) {
    return { content: "Blocked: read-only mode", exitCode: 1, isError: true };
  }
  return next(ctx);
});

// Secret redaction — wrap onChunk to scrub streaming output + final result
ctx.advise("tool:execute", async (next, ctx) => {
  const origOnChunk = ctx.onChunk;
  if (origOnChunk) {
    ctx.onChunk = (chunk) => origOnChunk(redact(chunk));
  }
  const result = await next(ctx);
  return { ...result, content: redact(result.content) };
});
```

The `onChunk` callback controls what the user sees during tool execution (streamed to terminal). See `examples/extensions/secret-guard.ts` for a complete implementation.

#### Rendering handlers

These are registered by the tui-renderer and let extensions customize how content is displayed.

| Handler | Signature | Description |
|---|---|---|
| `render:code-block` | `(language: string, code: string, width: number) → void` | Render a fenced code block (default: syntax highlighting) |
| `render:image` | `(data: Buffer) → void` | Display an image in the terminal (default: iTerm2/Kitty protocol) |
| `render:result-body` | `(body: ToolResultBody, width: number) → string[]` | Render structured tool result body (default: diffs or line lists) |

The `render:result-body` handler is called when a tool's `formatResult()` returns a structured `body`. Extensions can advise it to customize how specific result types are displayed:

```typescript
ctx.advise("render:result-body", (next, body, width) => {
  if (body.kind === "diff") return myCustomDiffRenderer(body.diff, body.filePath, width);
  return next(body, width);
});
```

Colours in the lines you return are kept; every other escape sequence is dropped, because the text often comes from outside. Draw images with `render:image`.

#### Custom handlers

Extensions can define their own handlers for other extensions to advise:

```typescript
ctx.define("my-ext:process-data", (data) => defaultProcessing(data));
// Other extensions can then advise("my-ext:process-data", ...)
```

## Content Transform Pipeline

The agent streams raw text. Before the renderer sees it, the text flows through a transform pipeline that breaks it into typed **content blocks**:

```typescript
type ContentBlock =
  | { type: "text"; text: string }                          // markdown text
  | { type: "code-block"; language: string; code: string }  // fenced code block
  | { type: "image"; data: Buffer }                         // PNG → terminal image protocol
  | { type: "raw"; escape: string }                         // raw terminal escape
```

The pipeline has two layers. **Parsers** turn raw text into blocks (e.g. detecting ` ``` ` fences and emitting `code-block`). **Post-transforms** operate on those blocks (e.g. taking a `code-block` with language "mermaid" and converting it to an `image`). `createBlockTransform` and `createFencedBlockTransform` are parsers; `bus.onPipe("agent:response-chunk")` is the post-transform layer.

| I want to... | Use | Layer |
|---|---|---|
| Match inline delimiters (`$$`, `<<`, etc.) | `ctx.shell.createBlockTransform` | Parser — text in, blocks out |
| Match fenced blocks (` ``` `, `:::`, `~~~`) | `ctx.shell.createFencedBlockTransform` | Parser — text in, blocks out |
| Transform blocks others produced | `bus.onPipe("agent:response-chunk", ...)` | Post-transform — blocks in, blocks out |

Parsers only read `text` blocks and pass other block types through. Post-transforms see all block types. This means they compose regardless of registration order — each operates on a disjoint domain.

### Inline delimiter transforms

Parsers that detect patterns like `$$...$$` within text. They handle streaming buffering and flush-on-done automatically — you just provide the delimiters and a transform function:

```typescript
ctx.shell.createBlockTransform({
  open: "$$",
  close: "$$",
  transform(content) {
    // content = text between delimiters (e.g. "E = mc^2")
    // Return ContentBlock(s) or null to keep original
    const png = renderToPng(content);
    return png ? { type: "image", data: png } : null;
  },
});
```

### Fenced block transforms

Parsers that detect line-delimited fenced blocks. Open/close patterns are regexes:

```typescript
// :::warning ... ::: admonition blocks
ctx.shell.createFencedBlockTransform({
  open: /^:::(\w+)\s*$/,
  close: /^:::\s*$/,
  transform(match, content) {
    const kind = match[1]; // "warning", "note", etc.
    return { type: "text", text: `⚠️ ${kind.toUpperCase()}: ${content}` };
  },
});
```

The tui-renderer uses this same primitive for standard ` ``` ` code fences — it's not special.

### Post-transforms: claiming blocks from other transforms

Use `bus.onPipe` to transform blocks that a parser already produced. This is how you claim specific code block languages, convert block types, or filter output:

```typescript
// A parser already turned ```mermaid ... ``` into a code-block.
// This post-transform claims it and converts to an image.
bus.onPipe("agent:response-chunk", (e) => ({
  blocks: e.blocks.map(block => {
    if (block.type !== "code-block" || block.language !== "mermaid") return block;
    const png = renderMermaid(block.code);
    return png ? { type: "image", data: png } : block;
  }),
}));
```

### Example: LaTeX image rendering

`examples/extensions/latex-images.ts` renders both `$$...$$` and ` ```latex ` blocks as terminal images — using a parser for the inline math and a post-transform for the code fences:

```bash
# Requires: latex + dvipng (brew install --cask mactex)
# Requires: iTerm2, WezTerm, Kitty, or Ghostty
agent-sh -e ./examples/extensions/latex-images.ts
```

## Custom Input Modes

Input modes change what happens when the user types and presses Enter. Each mode binds a trigger character (typed at the start of an empty line) to a custom `onSubmit` handler. The built-in mode (`>` for agent) is registered this way — it's not special.

The flow: user types trigger → prompt changes to show the mode → user types their input → presses Enter → `onSubmit` fires → your handler emits `agent:submit`. To steer the agent for this mode, build your instruction into the `query` string before emitting. `agent:submit` also takes the options of an agent mode (`readOnly`, `systemPrompt`, …; see [Event protocol](#event-protocol)), but your handler then has to check that the active backend enforces them (`ctx.call("backend:active").capabilities`). For a mode that only needs those options, no extension is needed: [`agentModes`](usage.md#agent-modes-and-presets) sets them.

```typescript
bus.emit("input-mode:register", {
  id: "translate",           // unique identifier
  trigger: "!",              // single char — typed at empty line start
  label: "translate",        // shown in prompt
  promptIcon: "⟩",           // chevron/icon character
  indicator: "🌐",           // status indicator before the icon
  onSubmit(query, bus) {
    bus.emit("agent:submit", {
      // prepend the mode instruction to what the user typed
      query: `[mode: translate] Translate the following to Spanish.\n\n${query}`,
    });
  },
  returnToSelf: true,        // re-enter this mode after agent finishes
});
```

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique identifier |
| `trigger` | `string` | Single character that activates the mode at empty line start |
| `label` | `string` | Shown in the prompt area |
| `promptIcon` | `string` | Chevron/icon character in the prompt |
| `indicator` | `string` | Status indicator before the icon |
| `onSubmit` | `(query, bus) => void` | Called on Enter. Usually emits `agent:submit` with `query` |
| `returnToSelf` | `boolean` | Re-enter this mode after the agent finishes |

Each trigger character can only be claimed by one mode. Slash commands and readline keybindings work in every mode.

## Terminal Buffer

A headless xterm.js terminal that mirrors the real terminal's output. Registered as a handler by the shell frontend (`src/shell/`); access via `ctx.call("terminal-buffer")`. Returns `null` if `@xterm/headless` is not installed, or if the shell frontend isn't loaded (e.g. in library/headless consumers).

```typescript
const tb = ctx.call("terminal-buffer");
if (tb) {
  const { text, altScreen, cursorX, cursorY } = tb.readScreen();
  console.log(altScreen ? "vim/htop is running" : "normal shell");
}
```

Key methods:
- `readScreen()` — clean text snapshot with cursor position and alt screen detection
- `getScreenLines(rows?)` — array of viewport lines (for compositing)
- `serialize()` — raw serialized output including ANSI sequences
- `altScreen` — whether the alternate screen buffer is active
- `write(data)` / `resize(cols, rows)` — manual control

Install the optional xterm dependency:
```bash
npm install @xterm/headless@5.5.0 @xterm/addon-serialize@0.13.0
```

## FloatingPanel

> **Note**: FloatingPanel is an internal utility in `src/utils/floating-panel.ts`, not part of the public ExtensionContext API. It's used by the [overlay-agent](../examples/extensions/overlay-agent.ts) example extension. Import it directly if you need it.

A composited overlay rendered over the terminal. Handles alt screen management, input routing, dimmed background compositing, scroll, and screen restore.

```typescript
import { FloatingPanel } from "agent-sh/utils/floating-panel";

const panel = new FloatingPanel(bus, {
  trigger: "\x1c",       // Ctrl+\ to toggle
  dimBackground: true,
  terminalBuffer: ctx.call("terminal-buffer") ?? undefined,
});
```

**Config options**: `trigger`, `width`, `height`, `maxWidth`, `minHeight`, `borderStyle` (`rounded`/`square`/`double`/`heavy`), `dimBackground`, `autoDismissMs`, `promptIcon`, `handlerPrefix`.

**Content API**: `appendText(text)`, `appendLine(line)`, `updateLastLine(fn)`, `clearContent()`, `setTitle(title)`, `setFooter(footer)`.

**Lifecycle**: `open()` → input → `submit` → `setActive()` → agent processes → `setDone()` → input (follow-up) or `dismiss()`. When hidden during active processing, the panel enters passthrough mode (renders TerminalBuffer content directly) until the agent finishes.

See `src/utils/floating-panel.ts` for the full API, handler hooks, and rendering customization.

## Remote Sessions

A remote session bundles all the wiring needed to route agent output away from stdout — compositor redirects, shell lifecycle advisors, and chrome suppression — into a single call. Use it when building side panes, web UIs, remote displays, or any extension where agent output should appear somewhere other than the main terminal.

```typescript
const session = ctx.shell.createRemoteSession({
  surface: mySurface,          // where output goes (RenderSurface)
  suppressQueryBox: true,      // hide query box (session has own input)
});

session.submit("what's on screen?");  // submit a query
session.close();                       // restore everything
```

### RemoteSessionOptions

| Option | Type | Default | Description |
|---|---|---|---|
| `surface` | `RenderSurface` | (required) | The surface to render agent output to |
| `suppressBorders` | `boolean` | `true` | Suppress response top/bottom borders |
| `suppressQueryBox` | `boolean` | `false` | Suppress the user query box (use when the session has its own input) |
| `suppressUsage` | `boolean` | `true` | Suppress token usage stats line |

If your extension wants to signal "this session is interactive — read the screen, prefer terminal_keys" to the LLM, register a context producer while the session is open. See `examples/extensions/overlay-agent.ts` for the pattern.

### What createRemoteSession handles

Internally, a remote session:

1. **Redirects render streams** — `"agent"`, `"query"`, `"status"` all route to the provided surface
2. **Keeps the shell interactive** — advises `shell:on-processing-start` and `shell:on-processing-redraw` to skip pause/redraw (it deliberately leaves `shell:on-processing-done` alone so the agent-turn state cleanup always runs)
3. **Suppresses chrome** — advises `tui:response-border`, `tui:render-user-query`, `tui:render-usage` based on options

Calling `session.close()` removes all advisors and restores all compositor routing in one call.

### Example: tmux side pane

```typescript
// Output-only: queries from main shell, output in side pane
const session = ctx.shell.createRemoteSession({ surface });
// session.close() when done

// Interactive: side pane has own input prompt
const session = ctx.shell.createRemoteSession({
  surface,
  suppressQueryBox: true,
});
conn.on("data", (d) => session.submit(d.toString().trim()));
```

### Example: overlay agent

```typescript
const session = ctx.shell.createRemoteSession({
  surface: panelSurface,
  suppressQueryBox: true,
});
session.submit(query);
// ... later, on dismiss ...
session.close();
```

## Shell Lifecycle Handlers

The shell's behavior during agent processing is controlled by three handlers. Two are advisable; the third runs unconditional cleanup and should not be suppressed.

### `shell:on-processing-start`

Default: pauses the shell (blocks PTY output and input) and acquires the agent-turn mute scope while the agent works. This is correct when agent output shares stdout with the terminal.

```typescript
// Skip pause — agent output goes to a separate surface
ctx.advise("shell:on-processing-start", (next) => {
  if (mySessionActive) return;  // don't pause
  return next();                // default: pause
});
```

### `shell:on-processing-redraw`

Default: re-enters agent input mode or redraws the shell prompt. This is the advisable half of "agent finished" — advise it to skip the redraw when your extension already owns the screen.

```typescript
// Skip prompt redraw — already handled by the extension
ctx.advise("shell:on-processing-redraw", (next) => {
  if (mySessionActive) return;  // skip
  return next();                // default: redraw / re-enter input mode
});
```

### `shell:on-processing-done`

Runs when the agent turn ends: it releases the agent-turn mute scope (unconditional state cleanup) and then calls `shell:on-processing-redraw`. **Don't advise this to return early** — skipping it would strand the mute scope past the end of the turn. Suppress the redraw via `shell:on-processing-redraw` instead.

> **Note:** `createRemoteSession()` advises `shell:on-processing-start` and `shell:on-processing-redraw` automatically. You only need to advise them directly if you're building custom lifecycle behavior without using remote sessions.

## Rendering Architecture

The tui-renderer turns content blocks into terminal output. All output flows through the **compositor**, which routes named streams (`"agent"`, `"query"`, `"status"`) to **render surfaces**. Extensions should never call `process.stdout.write` directly.

```
ContentBlock (from transform pipeline)
    ├── text        → MarkdownRenderer.push(chunk) → drainLines() → compositor
    ├── code-block  → ctx.call("render:code-block") → drainLines() → compositor
    ├── image       → ctx.call("render:image")       → compositor
    └── raw         → compositor.surface("agent").write(escape)
```

Extensions can redirect any stream to a different surface (e.g. a floating panel):

```typescript
// Redirect agent output to a panel
const restore = ctx.shell.compositor.redirect("agent", panelSurface);
// ... later ...
restore(); // back to stdout
```

Streams are hierarchical: `"agent:diff"` falls back to `"agent"` if no override exists. See [TUI Composition](tui-composition.md) for the full compositor design, surface API, and examples.

Rendering components follow a **return lines, don't write** convention — each returns `string[]`, making them testable in isolation:

- `renderBoxFrame(content, opts)` → `string[]`
- `renderDiff(diff, opts)` → `string[]`
- `renderToolCall(tool, width)` → `string[]`
- `renderSpinnerLine(state, label, opts)` → `string`
- `MarkdownRenderer.drainLines()` → `string[]`

## Yolo Mode

By default, agent-sh runs in **yolo mode** — all tool calls and file writes are auto-approved. To add permission prompts, load the example extension:

```bash
agent-sh -e ./examples/extensions/interactive-prompts.ts
```

To keep it, name the file where it is in `~/.agent-sh/settings.json`. A copy in `~/.agent-sh/extensions/` does not load, because the file imports agent-sh's own modules, which are not found from there:

```json
{ "extensions": ["/path/to/agent-sh/examples/extensions/interactive-prompts.ts"] }
```

## Theming

agent-sh uses a semantic color palette (~10 base roles). Override any slot via `setPalette()`:

```typescript
import type { ShellContext } from "agent-sh/types";

export default function activate(ctx: ShellContext) {
  ctx.shell.setPalette({
    accent:  "\x1b[38;2;38;139;210m",   // solarized blue
    success: "\x1b[38;2;133;153;0m",     // solarized green
    warning: "\x1b[38;2;181;137;0m",     // solarized yellow
    error:   "\x1b[38;2;220;50;47m",     // solarized red
    muted:   "\x1b[38;2;88;110;117m",    // solarized base01
  });
}
```

Load a theme like any other extension: `agent-sh -e ./my-theme.ts`
