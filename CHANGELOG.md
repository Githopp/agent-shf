# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases before this file are recorded in the git tags and GitHub releases.

## [Unreleased]

### Added

- Agents hand recent answers to one another through `<agent_events>`, after
  `<shell_events>`. The last 20 completed turns stay in memory; a query gets at
  most `agentHistoryTurns` (default 3, `0` off) unseen turns from other
  backend + agent conversations in the same folder, once. Each turn names its
  key, backend, model, time and latest shell command, with the question,
  answer and changed paths; stopped answers are marked, and tool output and
  thinking are not handed over. Answers over 2,000 characters keep head and
  tail, with full text in a separate `agent-<id>.out` spill file. Spill
  directories are 0700 and files 0600; terminal-only and jailed queries get
  inline text within `shellTerminalOnlyLines` instead of an unreadable path.
  `agentModes["#"].share: false` keeps a key's turns out entirely, history off
  sends neither kind of history and marks eligible turns sent, `/new` suppresses
  earlier hand-over, and a history/access switch treats the dropped
  conversation as a new source. Inserted text is XML-escaped and labelled as
  reports, not instructions.

- claude-code discovers the installed CLI's models and version with a
  no-prompt background initialize request (5-second timeout). Only allowlisted
  model/version fields are retained, not the response's account data; no answer
  keeps the old fixed list. `/model` offers the discovered list without
  `default`/`overflow`, while the `models` setting still wins. Backend display
  labels name the real model (`Opus 5.6`) without changing ids, each query's
  init corrects them, and top-level `modelLabels` take precedence. Discovered
  effort levels drive the thinking picker, with `default` first and per-key
  `--effort` flags; unsupported levels are omitted with one warning. Agent runs
  leave `--model` and `--effort` out unless the key sets a level. The bridge
  negotiates `--thinking-display=summarized` for thinking text and retries
  without it when the installed CLI reports an unknown option.

- `>>` asks two ash models the same question side by side: type `>` on the empty
  `>` prompt. The answers grow in two columns and end up one after the other at
  full width, with time and tokens. ← picks the second model
  (`agentModes[">>"]`, `false` turns it off). Both agents are read-only, the
  second has its own copy of the conversation, and Backspace goes back to `>`.

- `!!command` in an agent prompt runs the command in your shell, as `!command`
  does, and asks the agent what happened when it is over. A next command it
  stages waits as `!!command`, so Enter runs that and has it looked at too. The
  agent sees the command also with history off.

- `/new` starts a new conversation on the backend of the key you are in;
  `/clean` and `/fresh` are the same. The other backends keep theirs. On ash
  the old one stays saved: Esc on the fresh prompt lists it.

- `/system-prompt` opens `~/.agent-sh/AGENTS.md`, what ash is told in every
  conversation, in an editor, and `/prompt` a prompt file for a key from
  `~/.agent-sh/prompts` (a menu of them, `new <name>` for another). Both are
  sections of `/settings` too, and `/settings keys <key> prompt edit` opens the
  key's own file. The editor is vim, or the new `editor` setting (`"nvim"`,
  `"code --wait"`); without vim `$VISUAL`, `$EDITOR`, `vi` or `nano`. It runs at
  the shell prompt, the agent does not see it, and the agent prompt comes back
  when it closes. `AGENTS.md` is read on every question now, so an edit always
  counts from the next one.

- A key in `agentModes` can run as a Claude Code agent: `"+": { "label":
  "orchestrator", "backend": "claude-code", "agent": "orchestrator" }` runs its
  queries like `claude --agent orchestrator`, with the prompt, tools and model
  of the agent file Claude Code loads (`~/.claude/agents/<name>.md`, the
  project's `.claude/agents/`, plugins, built-ins; agent-sh does not read it).
  Only a backend with the `agent` capability runs it (claude-code), and only
  with access rw or j: in r and t the query is refused (`agent <name> needs rw
  or j access`), and on another backend too — ash never answers in its place.
  The model is the agent file's `model:` (the bridge leaves `--model` out of
  agent runs), the instructions the agent's own (no terminal helper; the key's
  own `systemPrompt` is still added). One Claude Code conversation per agent:
  keys with the same agent, or both without one, share one, and Esc's earlier
  prompts and going back work per agent. The ← picker has an `agent` segment
  left of the model (`h:on  rw  agent:orchestrator  claude-code (opus)`): ↑/↓
  step `none`, the agents claude-code lists and any agent a key names, typing
  filters them; it shows where an agent can run (rw or j on a backend with the
  capability) and, dim with `!`, wherever a key has one that cannot take
  effect, so it can be set back to none. Saved per key as `agent` (`none`
  removes it); the mode card has an `agent` row. The list claude-code gives:
  the bridge setting `"claude-code": { "agents": ["orchestrator"] }` when set,
  else the names Claude Code reported on its last start (yours, the project's,
  plugins', built-ins such as `general-purpose`, `Explore`, `Plan`).

- `agent-sh --silent` starts without the startup banner (the backend, the
  keys and the hints), and inside a running session it ends with exit status
  1 without saying that agent-sh already runs. Warnings and errors are still
  printed.

- In `normal` and `full` the usage line at the end of a turn ends with the
  time the whole turn took (`⬆ 1234  ⬇ 56  ctx: 1.2k/128k (1%) · 12s`; a
  message steered in does not restart it). A backend that reports no usage
  (the claude-code, pi and ACP bridges) gets the time on a line of its own.
  Under a second, no time is drawn; `clean` draws neither.

- A provider in `settings.json` can fetch its model list from its API:
  `"fetchModels": true` asks `GET <baseURL>/models` at every start, in the
  background, and keeps the answer in `~/.agent-sh/cache/models/<provider>.json`
  for the next start and for when the API cannot be reached. Each model
  brings its context window, whether it takes images and its thinking levels
  (Mistral's `reasoning_efforts`, `none` read as `off`), so `models` needs
  only the ids. Only chat models that can call tools and have no
  deprecation date are listed, one entry per model however many ids the API
  serves it under. A fetched model starts disabled: the model picker,
  `/model` and the keys offer only what the provider's `models` names (or its
  `defaultModel`). `/models` lists each such provider's models as enabled or
  disabled, with context, images and thinking levels, and picking one (or
  `/models <provider> <model>`) switches it on or off in `models`; disabling a
  model a key is pinned to says which keys can no longer switch to it.
- Each key can have its own colour: mode option `color` in `agentModes`, a
  name (`red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `gray`
  or `grey`, `bright-red`, `bright-green`, `bright-yellow`, `bright-blue`,
  `bright-magenta`, `bright-cyan`, `orange`, `pink`, `purple`) or `#rrggbb` /
  `#rgb`, set with `/settings keys <key> color` (the field's menu lists `default`,
  every name with a ■ swatch in it, and `hex`). Unset, the key keeps its own
  colour (`>` the theme's accent, cyan by default; `#` magenta, `?` yellow).
  Everything that belongs to the key wears it: its sign in the prompt, the
  box its question is drawn in, the spinner, the rules around the answer,
  its tool lines and the selected row of the menus under its prompt. An
  alias wears the colour of the mode it opens. Only what is drawn after the
  change takes it: the output already in the terminal keeps the colour it
  was printed in. The mode card has a `colour` row, `/settings keys` draws each
  key's sign in its colour and the key's line says `colour <name>` when it
  is set.
- One command per key, `/?`, `/>`, `/#` …: every key that exists (its own
  mode or an alias, not a free key) has a command named `/` and the key, and
  they follow `/settings keys` as keys are added, removed or relabelled. Alone it
  switches into that key's mode, as typing the key on an empty prompt does,
  and is not kept in the input history; `/<key> ` opens the key's menu
  (`print` first), `/<key> <field> <value>` sets that field as `/settings keys`
  would, and `/<key> <backend>` (`/- claude-code`) picks its backend.
  `/<key> print` shows the key's card in full (every line of its prompt, a
  `keys` row naming its aliases) and then its entry in `settings.json`.
  `/help` lists them.
- The window title names the open agent mode, so a terminal tab says which
  agent shell runs in it: `ash ? history · fish ~/projects` while a mode's
  prompt is open or a turn asked from it runs (`✳ ash ? history · …` while it
  works), `ash · <the shell's title>` at the plain shell prompt, with
  `promptIndicator` on (the default). The sign is the one the prompt shows,
  the label is left out when it is only the default `agent <key>`. For
  extensions: `input-mode:shown`.
- ← past the leftmost switch of the ← picker keeps the picks and opens the
  mode's settings: the `/settings keys <key>` menu of the key you are in (also
  when an alias opened it). A field set there comes back to that menu, on
  the field; Esc in a field's values goes back to it, Esc on it closes it.
  The banner's hint names it (`←←←←← settings`).
- `/settings keys <key>` sets the key's system prompt: a `prompt` field
  (`default`, a file from `~/.agent-sh/prompts` or a path, or `text` typed
  on one line) and, once the key has its own, `prompt-mode` (`append` or
  `replace`). The key's line in `/settings keys` names its prompt file.
- The ← picker's first switch is the thinking level, right of the model
  (`h:on  rw  ash (strata/swift)  [think:high] ↕ ● ❯`): ↑/↓ step the levels
  the backend declares (ash by default: off, low, medium, high, xhigh; a
  model's `reasoningLevels` or pi's own list may differ). It shows when
  the backend that answers this key has levels (ash, pi) and the key's
  queries go to the active backend; otherwise the first ← is the model, as
  before. The pick is saved per key when the picker closes keeping it (new
  mode option `thinking`; unset: the backend's own level), the mode card has
  a `thinking` row (the key's level, or `<level> (the backend's)`), and the
  banner's hint names thinking first. On ash the level applies to that key's
  queries only: the global `thinkingLevel` (`/thinking`) is not changed and
  answers the keys without one. On pi the key's level is set on pi's session
  when its query is sent.
- Esc in an agent prompt goes back to an earlier prompt, as Esc Esc does in
  pi: on an empty prompt it lists your prompts of this conversation (newest
  first); Enter goes back to just before the one picked and puts its text in
  the input to change and send again. Works on pi (its session tree) and
  claude-code (a fork of the session at that point); on ash the list is the
  tree below. Esc steps back one level each time: clear the text, the list,
  then out of the mode. For backends: `agent:get-prompts` (pipe) and
  `agent:rewind`.
- On ash, Esc on an empty agent prompt shows the conversation as a tree
  instead of the flat list: `main`, its prompts, and each sidequest under
  the prompt it started from — a line of conversation of its own, started
  after a prompt's answer, with main left as it was. Sidequests off your
  path are one gray row (first prompt, `N prompts`); `● here` marks where
  you are, and the prompt line shows a dim `side` while you are in a
  sidequest. Enter on a prompt offers `sidequest from here` and, on the
  prompts of the quest you are in, `go back and edit this prompt (forgets
  what came after)`; on main from a side, `back to main with a summary`
  (the side's model writes a few lines, printed for you to read and sent in
  front of main's next prompt) or `back to main, leave main alone`; on
  another sidequest, a switch into it to continue it. Going back in a quest
  forgets the sidequests started in the forgotten part; the tree is saved
  with the conversation (see resume below), and a new conversation is a new
  main. The other
  backends keep the flat list. For backends: `agent:get-quests` (pipe),
  `agent:quest-start`, `agent:quest-switch`, `agent:quest-summary`,
  `agent:quest-switched`.
- `/side <question>` (ash) asks on the side in a panel over the terminal
  while main keeps working — also typed while main answers, then not queued
  into main; the other backends refuse it with an error. The side starts from
  the last finished answer of the quest you are in and runs beside it on a
  child host of its own, read-only and as confined as the key (a jailed key
  keeps it in the jail, a terminal-only key gives it no tools), and never
  stages a command at your prompt. Its answer shows in the panel, titled with
  the question; main's output waits behind the panel and is shown when it
  closes. In the panel: Enter asks a follow-up (not while the side still
  answers), Ctrl-C stops the side's answer, Esc hides the panel (the side
  keeps running); bare `/side` opens an empty panel to type the question in.
  While main answers, Esc on the empty line opens the last side panel again.
  The side is a sidequest in the Esc tree, marked `running` while it answers;
  Enter on its row opens the panel again while main or the side is busy, and
  once both are done switches into it — from then on it continues in the main
  view with the key's normal access. For backends: `agent:side-start`,
  `agent:side-started`, `agent:side-ask`, `agent:side-cancel`,
  `agent:side-done`, `agent:side-start-failed`.
- ash saves each conversation to disk and Esc lists the earlier ones to
  resume: after every turn, every quest start or switch and every side
  answer, the whole tree (main and every sidequest) is written to
  `~/.agent-sh/conversations/<folder hash>/<id>.json`, with the key that
  started it (private: folders 0700, files 0600; a small `index.json` per
  folder for listing; files are kept, and a file that cannot be read is left
  out, not deleted). Esc on an agent prompt where nothing is asked yet lists
  this folder's saved conversations that this key started, newest first, at
  most 30 (first prompt, when, `N prompts`, `M sidequests`; the one you are
  in is never in the list). Enter resumes one: the tree comes back with the
  quest you were in, and a block shows where you stand. In a conversation,
  the Esc tree's last row `earlier conversations…` opens the same list (Esc
  goes back to the tree); with none saved, Esc leaves at once, as before.
  The other backends keep their own sessions. For backends:
  `agent:get-conversations` (pipe), `agent:resume-conversation`,
  `agent:conversation-resumed`, and `key` on `agent:submit`.
- The model picker (← in an agent prompt) searches as you type: `deeps`
  lists every model whose name or provider contains it, matched letters in
  white, picks the first, and ↑/↓ step through just those, across
  providers; ⌫ takes a letter back. For extensions: `ModePicker.search` and
  `ModePicker.choices`.
- `?` is built in: `explain`, a terminal-only mode that explains what your
  terminal shows. It sees only the terminal's text (your commands and their
  output), has no tools but `suggest_command`, and its instructions say so:
  explain, quote the lines that matter, name the command that would show
  what is missing, never claim to have opened or run anything. `"?": false`
  turns it off; a `"?"` entry replaces it.
- `/settings`: one menu for what can be set from the prompt, each row with
  its value now: `keys`, your `backend`, the `theme`, the `output` mode,
  the `focus` animation and the `models` a `fetchModels` provider offers.
  Pick a section, then a value; every level can be typed too
  (`/settings theme vibe`), and alone outside the shell's menus it prints
  each section's line. `/backend`, `/theme`, `/output`, `/focus` and
  `/models` stay as shortcuts; `/settings focus` sets the animation without
  turning focus on. Extensions add sections of their own with
  `settings:register-section`.
- `/settings keys` sets up the keys: every key that exists (its own ones,
  then aliases) with what each asks and may do, then `new` for the free
  ones, each in the colour it would wear; a key's fields (backend, model,
  access rw/r/j/t, history, label, remove); a field's values, each backend
  marked with what it cannot enforce for that key. Every level can be typed
  (`/settings keys ? backend claude-code`; a free key needs no `new`).
  Changes are saved to `agentModes` and the keys are registered again at
  once, no restart. A key without a backend of its own reads `pi (your
  backend)`, and its `backend` field's `default` names yours. `/backend
  <backend>` switches your backend as before, and its menu marks your
  backend, also while a pinned key's query has another one active. The
  banner's free keys point at `/settings keys`.
- For extensions: `input-mode:unregister` takes an input mode away;
  `command:register` takes `menu(words)`, a command menu one word at a
  time (an option with `edit` leaves the words in the input to type on),
  and a command with a menu completes its own words, not `@` files.
- `contentWidth` setting: agent responses now use the whole terminal width
  (`"full"`, the default) instead of a fixed 90 columns; a number caps prose
  and code blocks at that many columns.
- `modelLabels` setting: display names for models in the agent prompt, the
  model picker and the query box. Without a label, models of ash and pi are
  shown as `provider/id` (`ash (strata/swift-1.5)`), so two providers serving
  the same id can be told apart.
- The ← picker in agent prompts has switches left of the model: each further
  ← reaches one, ↑/↓ flips it: `rw` ⇄ `r` (read-only; the ●/○ indicator
  follows, `r!` where the backend cannot enforce it) and `h:on` ⇄ `h:off`
  (terminal history; off is a folder agent that sees none of your commands,
  and turning it over starts a new conversation). → moves back, Esc undoes
  every change, Enter prints a mode card (backend, model, access, history,
  the mode's instructions). New mode option `history` sets it for good;
  `--help`, the startup banner and the man page show the keys as arrow
  pictograms. Core handler
  `backend:capabilities` answers what any registered backend enforces.
- acp-bridge (`examples/extensions/acp-bridge/`): agents that speak the
  Agent Client Protocol as backends, Mistral Vibe (`vibe`, registered when
  `vibe-acp` is on PATH) or any listed under `"acp": { "agents": … }`.
  Streams answers, thinking and tool calls; models from the agent's session
  (`models` or a `model` config option) in `/model` and the ← picker;
  Ctrl-C sends `session/cancel`; a new session after `cd`; a crashing agent
  is reported with its stderr and restarted on the next query. It enforces
  no restrictions, so read-only, terminal-only and system-prompt modes
  answer on ash instead. A hand-written JSON-RPC client with no npm dependencies;
  flake package `acp-bridge`. `--backend vibe` without it suggests
  `agent-sh install acp-bridge`.
- `!command` in an agent prompt runs the command at the shell prompt, as in
  coding agents. New
  `InputModeConfig.shellEscape`, and public events `input-mode:shell-command`,
  `input-mode:run` (open a mode and submit in it, only from an idle, empty
  prompt) and `shell:prompt-ready`.
- Exit codes: the shell hooks put the last command's exit status on the
  prompt marker (bash, zsh, fish), so `shell:command-done` carries a real
  `exitCode` and the agent sees `exit N` under each command in
  `<shell_events>` (it was always unknown before).
- Terminal helper: a mode with history on and no system prompt of its own
  sends a short built-in prompt (stage the next command with
  `suggest_command`, explain what the last one did) to backends that take
  system prompts; a folder agent (history off) gets none. `suggest_command`
  is now available in every mode, not only read-only ones.
- pi-bridge: mode system prompts (appended as an `<agent_sh_mode>` section
  through pi's `before_agent_start`, or replacing the prompt) and a
  `suggest_command` tool; it declares `capabilities: { systemPrompt: true }`.
- ash reads a project `AGENTS.md` too (after `CLAUDE.md`, before `AGENT.md`).
- `shellHistoryWindow` setting (default 10): a fresh agent conversation (the
  first query, the first after the active backend changed, or after a session
  reset) starts with your last commands and their output.

- `agentModes` in `settings.json`: extra agent activation characters (`'`,
  `"`, `?`, …), each with an optional `provider`/`model` selection and
  `readOnly` mode. Mode model switches are session-only, unlike `/model`.
- Read-only agent runs. File-writing tools are hidden, shell commands run in a
  bubblewrap filesystem sandbox where available (otherwise shell tools are
  hidden), and the agent gets `suggest_command` so it can stage one command at
  the user's prompt for review before pressing Enter. The Nix package now puts
  `bubblewrap` on `PATH`.
- Commands staged by the agent are typed into the next shell prompt via
  `shell:queue-command`, so a pending input mode is cleared first.
- `agentPresets`: backend/model combinations (e.g. claude-code opus, ash
  strata qwen, pi deepseek) cycled with ↑/↓ in any agent prompt; the prompt
  shows the pick and it applies on submit, for the session only. Query history
  moves to Ctrl-P/Ctrl-N when presets are set.
- Agent-mode options `terminalOnly` (no tools; answers from the terminal
  history), `systemPrompt` / `systemPromptFile` / `systemPromptMode`
  (append or replace, file re-read per query), and `preset` / `backend` to pin
  a mode.
- Backends declare `capabilities` (readOnly, terminalOnly, systemPrompt). A
  query needing one its backend lacks answers on ash, which enforces them
  all; the prompt, the ← picker and the mode card name ash and say why. Only
  without ash is it refused with an error, never run unrestricted (pi
  enforces system prompts only, opencode none).
- claude-code-bridge: `/model` and preset model switching (`opus`, `sonnet`,
  `haiku` or full ids), read-only runs (Read/Glob/Grep plus Bash rewritten into
  the bubblewrap sandbox by a PreToolUse guard; no user settings, plugins or
  MCP servers), terminal-only runs, mode system prompts, and a
  `suggest_command` MCP tool; new Nix package `.#claude-code-bridge`.
- `agent-sh exit`, `/exit` and `/quit` leave the session; `AGENT_SH_PID` is
  exported to the inner shell. A man page, `agent-sh(1)`, ships with the npm
  and Nix packages.
- Jailed mode: mode option `jail`, or `j` on the ← ← access switch, which
  now goes `rw` → `r` → `j` (indicator `◐`). The agent changes files only in
  the project around your directory (its git work tree, else the directory),
  in a bubblewrap sandbox built from nothing: the system read-only, the
  project writable, an empty home, a private `/tmp`, the nix daemon (so
  `nix run nixpkgs#<tool>` gives it any tool without installing anything,
  also offline) and `/dev/kvm` for VMs (NixOS tests, `build-vm`,
  microvm.nix; the agent's instructions carry the recipes). Your files,
  `/run/user` (session bus, agents' sockets) and the host's `/tmp` are not
  there, nor most environment variables. Files in the project that run code
  later (`.git/config`, `.git/hooks`, agent settings) stay read-only; one
  that appears, or a protected symlink that was replaced, is moved to
  `~/.agent-sh/jail/quarantine` after the turn and put back as it was. nix's
  cache for jailed runs is the jail's own. A jail of `/` or your whole home
  is refused.
- The jail's web: `w:on` / `w:off` right of `j` in the picker (on by
  default). On: the internet through pasta, nothing on your machine; off:
  loopback only, nix still downloading through its daemon. Without pasta, web
  on shares the machine's network, and the mode card says so. A note under
  the answer names what the jail refused or moved.
- Every backend runs in the jail: ash's tools in one jail per session
  (`bash`, `read_file`, `write_file`, `edit_file`, `grep`, `glob`, `ls`);
  claude-code, pi and ACP agents (Vibe) whole, with what they run.
  Each keeps its sessions and credentials; its settings, hooks, plugins,
  skills and trust lists are read-only, and claude-code gets a fresh copy of
  `~/.claude.json` at each start. With the web off a whole agent reaches only
  its own API, through agent-sh's proxy (`jail.egress` adds hosts). Flipping
  `j`, `r` or `w` restarts it there, the conversation kept. pi runs as a
  process of its own in the jail (`pi --mode rpc`), back in-process outside.
- `r` on pi and ACP agents: the same jail with the project
  read-only, instead of answering on ash. A read-only jail keeps the `rw`
  folders read-only too.
- Jail settings: the `jail` section (`web`, `kvm`, `nix`, `rw`, `ro`,
  `egress`) and a key's own `"jail": { … }` on top of it; a `web` field in
  `/settings keys` for a jailed key; the mode card lists what the jail reaches.
  For backends: `capabilities.jail`, the `sandbox:jail-status`,
  `sandbox:jail-spawn` and `sandbox:jail-instructions` handlers, and
  `agent:submit`'s `jail` (also sent with `readOnly`, for a backend that
  holds read-only with a jail).
- Colour themes: the `theme` setting and `/theme`. `/theme` alone switches
  to the next theme (with two, a toggle), `/theme <name>` picks one; the
  choice is saved to settings.json. Ships `default` and `vibe` (dark pinks,
  purples and blues, the pi theme `vibe-nix`); themes are written in pi's
  theme format, so a pi theme carries over unchanged. A theme extension
  (`setPalette`) still wins at startup.
- For extensions: the `input-mode:query` event (mode `id`, the `promptIcon`
  the prompt showed and its `color`) when a query is handed to an input
  mode, `InputModeConfig.picker(key)` receives the key the mode was opened
  with (its trigger or an alias), and `tui:render-user-query` gets that
  key's styled sign and its colour as fourth and fifth arguments (the default
  `❯` and the palette's accent when no input mode is behind the query).
- What you change in the ← picker is saved to settings.json (`agentModes`, on
  the key you opened; an alias saves its target key): access, history, the
  jail's web, the model, a preset. It is written when the picker closes
  keeping it (Enter, →, typing); Esc still undoes every change. Before, a
  pick lasted only for the session.
- `t` is the fourth level of the ← ← access switch: `rw → r → j → t → rw`,
  ↑ the other way. Any key can be switched to it and back; going between `t`
  and the other levels starts a new conversation, as history off does.
- The terminal's window title carries agent-sh's mark: `ash · <the shell's own
  title>`, and `✳ ash · …` while a turn runs, so a window or tab shows where
  agent-sh runs and whether its agent works. Every title the shell writes is
  kept (fish rewrites it on each prompt, a theme in bash or zsh too) and given
  the mark on its way to the terminal; the rc agent-sh writes into bash, zsh
  and fish now sets only the folder. `promptIndicator: false` leaves the
  title to the shell.
- Type while the agent works: on a question asked from a mode, two rows stay
  pinned under the output — the spinner line and, under it, the mode's prompt
  line with your text and the cursor in it — and the output scrolls above
  them, into the terminal's scrollback. What you type shows there also while
  the answer streams, and that line is a real line editor: ←/→, Home/End,
  Ctrl-A/Ctrl-E, Ctrl-B/Ctrl-F, Delete and Ctrl-D, Backspace, Ctrl-U, Ctrl-K,
  Ctrl-W, Alt-B/Alt-F/Alt-D and Alt-Backspace edit it, Shift-Enter puts a
  line break (shown as `↵`), and a text longer than the line scrolls
  sideways with `…` where it is cut. Enter sends it: ash takes it into the
  running turn at its next step (its own query box; `1 queued` until then),
  while claude-code, pi and ACP agents ask it as the next query of the same
  key when the turn ends. Esc clears it, Ctrl-C cancels the turn and says
  what was never taken (`not sent (cancelled): …`). Text left unsent goes
  back into the mode's input when the turn ends. Ctrl-T and Ctrl-O work
  there too, and a terminal's own reply never becomes text. The footer steps
  aside while a command the agent runs in your shell or a tool's own prompt
  draws.
- Output modes: `outputMode` says how much of a turn is drawn, and
  `/output clean|normal|full` sets and saves it (alone, it says which one is
  on); Ctrl-O cycles `normal` → `clean` → `focus` → `full` at the shell
  prompt, in an agent prompt and while an agent works. `clean` draws the
  question and the answer only (no thinking, no tool lines or tool output, no
  usage line; a staged command still shows), `full` everything, nothing cut:
  the thinking text, each tool call's exact arguments under its line
  (pretty-printed JSON; a lone command as `$ <command>`), every line of the
  tool's output (no "… more lines"), whole diffs and every member of a read or
  search batch, long lines wrapped instead of cut. `normal` keeps its caps
  (`maxCommandOutputLines`, `readOutputMaxLines`, `diffMaxLines`, five members
  per batch). Ctrl-T still toggles the thinking text.
- Output mode `focus`: `/output focus` and Ctrl-O (`normal` → `clean` →
  `focus` → `full` → `normal`) draw none of a running turn — no thinking,
  no tool lines or their output, no diffs, no usage line, no streamed text:
  your question, in a box framed in the key's colour (its sign on the left,
  the backend and model on the right, the elapsed time and `· N queued` in
  the bottom border; at most three rows of the question, `… N more lines`
  after two), and under it the prompt line you type in. `focusAnimation`
  picks how the frame moves: `light` (the default: a light runs around the
  frame, about one lap every 2.4 s), `pulse` (the whole frame slowly
  brightens and dims, every 2 s) or `off` (a still frame).
  `/focus light|pulse|off` sets and saves it and turns focus on; `/focus`
  alone toggles focus, and off goes back to the mode that was on before.
  When the turn ends it is drawn in one piece: the question's box (each
  question of the turn, the ones steered in too; the last one keeps the time
  the turn took in its bottom border, as `12s`), the final answer — the text
  after the agent's last tool call; what it wrote before one was narration
  and is left out — then the commands it staged (`→ at your prompt: …`),
  errors and `(cancelled)`. Switching into or out of `focus` while the agent
  works applies at once: into it, what is drawn stays and the rest waits for
  the end; out of it, what the agent did while hidden is drawn at once in the
  new mode, with its real times, and the turn goes on live. A turn without a
  footer (not asked from a mode) draws `focus` like `clean`.
- Output mode `think`: `clean` with the agent's thinking. `/output think`,
  `/settings output` and Ctrl-O (now `normal` → `think` → `clean` → `focus`
  → `full` → `normal`) pick it. It draws the question, the thinking text as
  the backend streams it (dimmed, as in `full`), the text the agent writes
  between steps and the answer under a thin rule; no tool lines, tool output,
  diffs or usage line. A hidden tool call between two stretches of thinking
  leaves a blank line, and the spinner runs while the tool does. Ctrl-T
  still collapses the thinking; leaving `think` puts it back as it was, and
  leaving it while the agent thinks ends the thinking under its rule.

### Changed

- Tool lines and the selected row of the menus under an agent prompt wear
  the key's colour, as the rest of its turn does; they were always yellow
  and always cyan, in every key.
- A backend keeps its conversation when another one answers in between
  (`>` on ash, `?` on pi, `>` again goes on with the first): ash keeps a
  snapshot of its conversation when it steps aside and hands it back;
  pi's session folder stays until agent-sh exits, and back in the same
  folder pi starts on the session file it left; an ACP agent loads its
  session again (ACP `loadSession`, as Vibe can) and opens a new one where
  it cannot. claude-code already did. Shell history is tracked per backend +
  agent conversation: the one coming back gets the commands it missed while
  another answered, not the recent ones again, while a conversation's first
  query (or its first after a reset) still starts with the last
  `shellHistoryWindow` commands. Plain Claude and each Claude Code agent have
  independent cursors, and a targeted reset touches only that agent.
- The agent's folder is taken when you open a mode, not followed: the git
  root of the folder your shell is in then (or that folder itself outside
  git), kept while the mode is open, also through `!cd`. Every backend works
  there — ash's tools, claude-code, pi, Vibe, and the jail's project — and
  the agent sees it as `<cwd>`, with your shell's folder as `<shell_cwd>`
  when they differ. Asked from another folder than its last query, a backend
  starts a new conversation and says `(new conversation in ~/path)`, with
  your recent commands when history is on; from the same folder it goes on,
  also after closing and reopening the mode.
- pi-bridge runs the `pi` you have installed as a process of its own
  (`pi --mode rpc`, from `pi.executable` in settings or `pi` on PATH), not an
  embedded SDK: it is your pi, with its settings in `~/.pi/agent`, its
  models, auth and extensions, and its updates come with it. Another folder
  starts a new pi there; a change of jail restarts it in the same folder with
  the conversation carried over. The bridge has no npm dependencies any more,
  so `agent-sh install pi-bridge` only copies it and the Nix package
  `.#pi-bridge` is a plain copy like `.#acp-bridge`; agent-sh's background
  bridge updates and the daily CI job no longer touch pi. An existing install
  keeps its old copy: reinstall with `agent-sh install pi-bridge --force`,
  or, on Nix, link `.#pi-bridge` from the store again.
- claude-code-bridge runs the `claude` you have installed (from
  `claude-code.executable` in settings or `claude` on PATH), one process
  per query (`claude -p`, stream-json over its stdin and stdout), not the
  embedded Agent SDK: its updates come with your Claude Code. The modes work
  as before, through `claude`'s own flags: `suggest_command` comes from a
  small MCP server the bridge ships (`suggest-command-mcp.js`), and
  read-only and terminal-only runs get their `PreToolUse` guard from a hook
  script (`restrict-hook.js`, passed with `--settings`). The bridge has no
  npm dependencies any more, so `agent-sh install claude-code-bridge` only
  copies it, no Claude Code comes bundled with it, and the Nix package
  `.#claude-code-bridge` is a plain copy like `.#pi-bridge`. An existing
  install keeps its old copy: reinstall with
  `agent-sh install claude-code-bridge --force`, or, on Nix, link
  `.#claude-code-bridge` from the store again.
- Every agent-mode key has a colour of its own (`>` takes the palette's
  accent, cyan unless a theme changes it, `#` is magenta, `?` yellow,
  `-` green …; no other key is cyan), used for its sign in
  the prompt, in the mode card and in the title of the box around your query,
  which so far always said `❯` whatever mode asked. The startup banner shows
  each key in its colour. The whole turn wears it: what you type in the
  prompt, the box around the query and the query in it, the spinner and the
  rules above and below the answer, which were always the accent colour.
- An alias (`"#": ">"`) shows the key it was opened with, not its target's
  icon: the `>` mode opened with `#` says `#`, also in the mode card and the
  query box, and keeps that sign when it reopens after a response.
- Starting agent-sh inside a session now says how to leave it and that
  settings only apply after a restart; `--help` lists the agent-prompt keys.
- `config:switch-backend` takes `persist: false`, and switching to the
  already active backend no longer starts it a second time.
- A mode's model switch waits until the backend confirms it (pi switches
  asynchronously); a rejected switch refuses the query instead of answering
  with the previous model.
- pi-bridge now targets pi SDK 1.x under the `@earendil-works` scope
  (`@mariozechner/pi-*` is deprecated upstream): `modelRuntime` replaces
  `modelRegistry` (async `getAvailable`, `getModel(provider, id)`), the
  runtime gets an explicit `agentDir`, sessions re-bind subscriptions and
  `bindExtensions()`, mid-run submits queue via `followUp()` instead of
  failing, and `agent_settled` (not `agent_end`) ends the processing state.
  Also new: a prebuilt `pi-bridge` package in the Nix flake — the extension
  ships with resolved `node_modules`, so hosts can symlink it read-only into
  `~/.agent-sh/extensions/` (the `agent-sh install` path remains for
  npm-managed hosts).
- The `rolling-history` built-in is stock-disabled: no backend activates it. The persistent turn store, cross-session history, the `conversation_recall` tool, the `/history` command, and the built-in compaction strategy are inert by default; existing `~/.agent-sh/rolling-history/` files stay untouched on disk. Consequences stock: the auto-compact trigger and `/compact` find no strategy (the live conversation grows to the provider's context limit), and no prior-session history is prefetched at launch. The extension remains for hosts that opt in (see `docs/context-management.md`).
- A terminal-only key such as `?` answers, stages at most one command at your
  shell prompt and closes: you are back at the shell, not in the agent
  prompt. Its staged command shows once as `→ at your prompt: <command>`,
  not as a tool run with `✓`.
- The keys that are not terminal-only (`>`, `#`, …) stay open after an
  answer: the prompt comes back, empty, until Backspace on the empty input or
  Ctrl-C (with a picker or a menu open, Ctrl-C backs out of that first; Esc
  steps back as before). While an agent works, Ctrl-C cancels the turn and
  the mode stays open. A command the agent stages with `suggest_command`
  waits in the mode's line as `!command`: Enter runs it in your shell, as if
  typed, and when it is done the mode opens again by itself, the same key and
  an empty input, without asking the agent anything; the output reaches the
  agent with your next query. A `followUp` left in settings.json is ignored.

### Removed

- Bridge updates: no bundled bridge carries an SDK any more, so the daily CI
  job that committed SDK bumps to `main`, `nix/update-bridges.sh`, the
  background updater for installed bridges (`~/.agent-sh/bridges/`), its
  `autoUpdate` setting and `AGENT_SH_NO_AUTO_UPDATE` are gone.
  `agent-sh update` only says so; installing or uninstalling a bridge
  removes the versions the updater kept.
- The opencode bridge (backend `opencode`), with its jail harness and the
  jail's `ingressPort` / `ingress()` option, which only `opencode serve`
  used. The `opencode` and `opencode-go` model providers for ash (OpenCode
  Zen) stay, and so do `opencode.json` and `.opencode` in the jail's
  protected files.
- The settings `historyMaxBytes`, `historyStartupEntries` and `diagnose`,
  which nothing read any more. The dormant `rolling-history` has its own:
  `"rolling-history": { "maxBytes", "prefetchEntries" }`.
- Exports nothing used, from the public `agent-sh/utils/*`: `file-watcher`,
  `ref-counter`, the colour constants in `ansi`, `renderDiffAsync`,
  `dedupeToolResults`, `findToolCallIds`, `stubToolResults`,
  `isQuietCommand` and `renderToolResult`.

### Fixed

- `cd` into a folder with `%` in its name (`100%`) no longer ends agent-sh, and
  `a%20b` is no longer read as `a b`.
- An emoji typed or pasted at the shell prompt arrives whole, not as broken
  characters.
- A paste whose end arrives in two reads no longer leaves the trigger keys dead
  for the session.
- A message sent while the agent answers no longer deletes the table it is
  writing; a half line or an open code block stays above the new question.
- A backend that cannot start gives way to the one before it, which keeps its
  conversation. It was counted as active and, asked twice with `/backend`, saved
  as the default, so the next agent-sh did not start.
- Escape sequences in a file no longer reach the terminal through the diff: they
  are shown as signs (`␛`).
- Escape sequences in a command's output, a search result, the agent's answer or
  an error no longer act on the terminal: a file the agent printed with `cat`
  could clear the screen or fill the clipboard. Colours stay, and of a progress
  bar the last state is drawn.
- `printf %s "$KEY" | agent-sh auth login openai` saves the key without a final
  newline too; it did nothing and said nothing.
- agent-sh starts when a local Ollama (`--provider ollama`) or `OPENAI_BASE_URL`
  is the only provider: it waits for the server's model list, 5 seconds at most.
- ash starts with any built-in provider's key: with only `OPENCODE_API_KEY`,
  `OLLAMA_API_KEY`, `ZHIPU_API_KEY` or a ChatGPT sign-in (`/codex-login`)
  it said `no LLM provider configured` and refused. `agent-sh auth` lists
  opencode and ollama-cloud, and a key in `settings.json` or `keys.json`
  now goes before `OPENCODE_API_KEY`, as for the other providers.
- ash-mcp-bridge stops its MCP servers when you leave agent-sh, and on
  `/reload`, which used to start each one again next to the old one.
- The docs told you to copy `interactive-prompts.ts` to
  `~/.agent-sh/extensions/` for permission prompts. It cannot load from
  there, so tools kept running without asking; name the file under
  `extensions` in `settings.json` instead.
- `clean` no longer glues the agent's text across a tool call it hides: what
  it wrote before the call and after it ran on in one line ("…the
  config.The answer."); now the text after starts a new paragraph, and the
  spinner runs while the hidden tool does (it stopped once text was drawn).

- claude-code: a usage limit reached in the middle of an answer is said
  (`You've hit your 5-hour limit · resets 4:30am`). The turn used to end
  without a word, because text from before the limit counted as the answer.
- claude-code: while Claude Code waits to ask an overloaded or unreachable
  API again, agent-sh says why, which try comes next and in how many seconds
  (waits of 5 s and more). It showed only the spinner, for minutes.

- claude-code: the bridge waits for its background subagents. Claude Code runs
  the subagents it starts in the background; the main turn ends while they
  work, and their results start a new turn. The bridge used to stop `claude`
  10 s after the main turn, killing a subagent still at work; now it waits
  until no background subagent runs and the turns their results start are
  done. Ctrl-C still stops it all.

- `?` sees a long command output whole (it got 10 lines from the top and the
  bottom and a note to use read_file, which it does not have, so it said the
  part it needed was cut off); new setting `shellTerminalOnlyLines` (default
  1000) caps the lines it gets, newest command first, and a longer output is
  cut in the middle with a note to suggest a narrower command.
- pi: a command's output no longer repeats while it runs (pi sends all of it
  each time; only the new part is shown now).
- In fish, Esc at the shell prompt no longer turns the agent keys off: `>`
  was typed into the shell until the next Enter, so agent-sh looked gone
  (and starting it again said it was already running). In bash and zsh only
  the Alt key that Esc starts counts, and only one that can fill the line.
- bash: Enter on an empty line reported a phantom command (the first
  `PROMPT_COMMAND` function, e.g. starship's hook) to `<shell_events>`: the
  DEBUG trap took it for the user's command. The trap now ignores the prompt
  hooks.
- bash with a prompt that rebuilds `PS1` before every prompt (starship)
  never sent the end-of-prompt (READY) marker: it was appended to `PS1`
  once, at startup. The prompt hook now re-appends it when it is missing.
  The live PTY smoke tests also look for shells under
  `/run/current-system/sw/bin`, so they run on NixOS instead of skipping.
- After the active backend changed (a mode pinned to another backend, then
  `>` again), the new conversation never saw the commands you ran before:
  each command was sent once, to whichever backend asked first. pi and ash
  start a new conversation when they are switched back to, so they lost
  them. Such a conversation now starts with the last `shellHistoryWindow`
  commands. The very first query also gets only those, no longer every
  command since agent-sh started.
- pi-bridge: `/model` (and its completion) failed with "async handler in sync
  pipe" since pi 1.x lists models asynchronously; `/model` printed "Model:
  none" and `/model <id>` "Unknown model". The bridge now answers
  `config:get-models` from a model list cached at boot and refreshed on each
  ask. Preset switches (`persist: false`) no longer print a "Model:" line.
- pi-bridge tests ran against the real pi SDK (with the developer's own
  `~/.pi` config and credentials): the mock loader only intercepted the old
  `@mariozechner` package name. It now intercepts `@earendil-works` too, and
  the stub implements the 1.x surface (`getAgentDir`, async `modelRuntime`,
  `bindExtensions`, `followUp`, `setModel`).
- The Landlock plan test is skipped without `python3`, like the other
  Python-backed tests, instead of failing on the missing interpreter.
- `agent-sh install` from a read-only bundle source (notably a Nix-built
  agent-sh, whose packaged `examples/extensions` are world-read-only) copied
  the extension with its 0444/0555 store modes; `npm install` then failed with
  EACCES creating `node_modules`. The installer now restores owner-write on
  the copied tree.
- Interactive launches prefer the actual parent shell (bash/zsh/fish) over a
  stale `$SHELL`, so launching from fish no longer starts a bash session on
  systems where `SHELL` still says bash.
- Bash sessions on NixOS are no longer replaced by fish when `/etc/bashrc`
  loads: the guard variable is set in the child environment before `--rcfile`
  runs, then removed after the user's config has loaded.
- Replies from a provider that sends content as a list of parts (Mistral's
  API) showed `[object Object]`; their text shows, and their thinking goes to
  the thinking display.

## [0.17.0] - 2026-11-05

### Added

- `agent-sh/runtime`: explicitly composed headless hosts with callable runs,
  steering, cancellation, snapshots, owned child runs and awaitable disposal
  (#284). Main agents and subagents share the full ash engine; extensions keep
  the same agent surface, with per-host settings and tracked cleanup. Tool
  delegation keeps the parent's policy checks, and tools can run in a separate
  process. See `docs/programmable-agent-sketch.md` and
  `examples/programmatic-agent.ts`.
- Provider setting `requestBody`: extra fields merged into every request, e.g.
  OpenRouter routing options. It cannot override `messages`, `tools`, `model`
  or `max_tokens` (#291).
- Models and providers can declare the thinking levels they accept
  (`reasoningLevels`, from a provider extension or `settings.json`). `/thinking`,
  its completions and shift+tab offer only those, the one global preference maps
  to the nearest declared level, and declared levels are sent as is. Codex reads
  each model's levels from `~/.codex/models_cache.json`; native DeepSeek is
  `off, high, max`, so `xhigh` now sends `max`; Ollama, opencode and
  `OPENAI_BASE_URL` servers declare `off`–`high` instead of silently clamping
  `xhigh`. `/thinking` also accepts `minimal` and `max`. Subagents apply the same
  levels through their provider's reasoning hook. Idea from asHub (thanks
  @firslov).
- Steering messages take an optional `id`. Re-sending `agent:steer` with a
  pending `id` edits that message in place, `agent:steer-cancel { id }` removes
  that message rather than the last one, and queued, consumed and dropped
  events carry the ids. Ported from asHub's kernel patches (thanks @firslov).
- subagents, for long workflows (#291, #295):
  - Long single-turn runs compact when the model's context window is known:
    the oldest tool results are cleared first, then the middle is cut as ashi
    does, with no model call.
  - Per-agent write roots (`write: [...]`, `[]` for read-only), per-call
    `max_steps`, and a run-level `budgetUncached` cap on billed tokens.
  - `provider=` per run, `Agent` or turn, so one workflow can mix providers;
    keys stay with the agent backend.
  - Child runs send the provider's cache-routing header (Codex
    `prompt_cache_key`), keyed on the conversation's opening.
  - `live=`: a file re-read before every model call as dynamic context.
  - `Agent.context()` reports the latest prompt size and cache hits
    (`chat_size`).
  - Workflow transcripts log one `request` line per model response.
- subagents: `spawn_agent { resume: "s3", task }` continues a finished
  subagent's conversation, and `{ resume: "s3" }` re-reads its full answer.
  Parallel results get a count line and mark subagents that stopped early,
  large fan-outs are clipped to a share each, and repeated parallel tasks are
  refused. Ideas from asHub's `subagent_resume` and `agentswarm`.
- bash tool: optional `AGENT_SH_BASH_MAX_TIMEOUT` cap, and a message when a
  command was killed by its timeout (#295).

### Changed

- `spawn_agent` answers end with their subagent id (`[subagent s3]`), and
  parallel sections are headed `## [1] reviewer · s3`.
- Subagent runs ride out endpoint outages: transient model-call failures retry
  within a 45-minute window (backoff capped at 60 s) instead of failing after
  4 attempts and losing the run's in-memory steps (#295).
- `agent-sh run`: SIGTERM cancels gracefully (finally blocks run, state is
  saved); a second SIGTERM exits (#291).
- `onUsage` reports every response, with `finish_reason`, `duration_ms` and
  `first_token_ms` (#291).

### Fixed

- A model stream cut mid-response (undici `terminated`, LiteLLM
  `APIConnectionError … Connection closed`) is retried instead of ending the
  run; nothing from a cut stream has been recorded, so earlier steps are kept.
  A reply with neither text nor tool calls is re-sent (up to twice), and a reply
  whose reasoning used all of `max_tokens` now fails with a clear message (#291).
- API keys changed in `keys.json` or `agent-sh auth` apply on the next
  `agent:providers:changed` without a restart: built-in providers read their
  key when providers are refreshed, an active session switches to the new key,
  and a removed key disables the client with a clear error instead of reusing
  the old one.
- `--model X` without `--provider` starts on a provider that offers `X`
  instead of sending `X` to the default provider. Startup fallback also skips
  providers that have a key and endpoint but no model.
- A `settings.json` that cannot be parsed is no longer overwritten by `/model`
  or `/backend`. The selection applies to the session and the message says it
  was not saved. JSON parse warnings for `settings.json` and `keys.json` no
  longer quote file contents, which could include API keys.
- `/codex-login` on Windows opens the full OAuth URL; `cmd /c start` cut it at
  the first `&` (#285, #286, thanks @firslov).
- subagents: a run whose model id is listed by several providers uses its own
  provider's reasoning levels and context window (#296).
- sandbox: with bubblewrap, a run file or write dir under `/tmp` is refused,
  since `/tmp` is private inside the sandbox (#283).

## [0.16.1] - 2026-10-25

### Fixed

- Codex requests no longer time out during slow uploads or silent reasoning,
  and a completed answer is no longer discarded when the upstream connection
  closes untidily (#281, thanks @firslov). The proxy acknowledges the SSE
  stream right after local authentication and keeps the client connected with
  heartbeats while upstream work continues; credential, upload and stream-idle
  deadlines are separate and configurable (`credentialsTimeoutMs`,
  `headersTimeoutMs`, `idleTimeoutMs`). Transient connection failures are
  retried once, but only before any text, reasoning or tool output has been
  sent, so a recovery never replays partial output; cancellation, certificate
  failures and spent local deadlines are never retried. Cancellation now
  also reaches in-progress retry waits, and a shared token refresh survives
  one of its waiters going away.
- Retry waits for a failed request now release their abort listener instead
  of accumulating one per attempt.

## [0.16.0] - 2026-10-21

### Added

- Workflow files in Python: `agent-sh run campaign.py`, and `.py` files in the
  workflows folders. The file is an ordinary `asyncio` program (`from agentsh
  import run, Agent, race, budget`) in its own process, with agent-sh running
  the agents for it, so the journal, resume, budget, dry run and sandbox work
  as for JavaScript files. Concurrency is plain `asyncio.gather`, cancelling a
  task stops its agent, and `returns` takes a dataclass. Needs Python 3.9+.
  The file can use Ray, Dask or submitit for its own compute while the agents
  stay in the agent-sh process. A guide to writing them (`PYTHON.md`) ships
  with the subagents extension and is registered as a skill.
- Workflow scripts: `checkpoint(name, fn)` (Python: the `@checkpoint`
  decorator) saves the result of the script's own work, such as a test suite
  or a build, so a resumed run gets the saved result instead of doing it again.
- Workflow and `spawn_agent` subagents use your thinking level when the agent
  or call doesn't set one, and a per-call `thinking` now reaches models whose
  provider is defined in settings (it was dropped unless the provider declared
  `supportsReasoningEffort`).
- Workflow runs record how many of their tokens the provider served from its
  prompt cache: `run.json`, `--status` and the progress line show
  `N tokens (M cached)`, and scripts can read `budget.cached`.
- `agent-sh run file --resume` without an id continues that file's latest run,
  and a resume given no arguments repeats the earlier run's.
- Built-in `codex` provider: use a ChatGPT (Codex) subscription with `ash`.
  A loopback proxy translates Chat Completions to the Codex Responses API and
  signs requests with ChatGPT OAuth (`/codex-login`, `/codex-status`,
  `/codex-logout`). The proxy starts only once you're signed in; disable it
  with `"disabledBuiltins": ["codex-provider"]`. If you installed the earlier
  `codex-provider` example extension, remove it from `~/.agent-sh/extensions/`;
  the existing sign-in in `~/.agent-sh/codex-provider/` carries over.
- `agent-sh run <file> [args]` runs a workflow file directly: no shell, no TUI,
  no main-agent turn. The file can `export const config` to declare its setup
  (extra agent dirs, concurrency, run caps, a token budget, and `hours` for a
  deadline), so a whole campaign lives in one file.
  `--resume <id>` continues a failed run. Extensions read their section through
  a `run:config` handler and enforce it via the `run:checks` and `run:wrap`
  pipes; the run fails closed when a config key isn't handled by anything (a
  typo, or an extension that isn't loaded) or a requirement can't be met.
- `sandbox` example extension: a run file's `config.sandbox` limits what every
  agent may write and read, adds rules from your own policy files, and restarts
  the whole run inside an OS sandbox where one actually works (probed, not just
  found): bubblewrap on Linux, falling back to Landlock where user namespaces
  are blocked, and Seatbelt (`sandbox-exec`) on macOS. Without one it runs with
  the guard only, unless `os: "required"`. `SBX_GUARD=1` arms the guard for
  callers that start agent-sh themselves.
- Easier workflow scripts: `run(agent, task, { returns })` with shape shorthand
  (`{ verdict: "clean | issues", findings: "string[]", line: "integer?" }`,
  `[{ ... }]` for lists of objects), `run(null, task)` for ad-hoc subagents,
  `map(items, fn)` for fan-out (in order, `null` for failures), dedented task
  text, and declared arguments (`export const args`) parsed from `--flags`.
  `agent-sh run <file> --help` lists them; `--dry-run` walks the script with
  placeholder answers and no model calls. Older scripts keep working.
- `examples/workflows/campaign.ts`: a run-file template.
- Subagents for more than code: `explore` (read-only exploration of files,
  documents or data), `plan` and `research` (answers from the web and local
  files, with sources), plus a bundled `research` workflow (split the question,
  research the parts in parallel, check the claims, combine with sources).
  `review-loop` takes `--focus` angles.
- Other extensions can add agents and workflows by advising the
  `subagents:agents` and `subagents:workflows` handlers, whichever loads first
  (types `AgentRegistration` and `WorkflowRegistration`).
- Watching a workflow run: `agent-sh run` prints when each subagent starts, and
  a "2 working, 5 queued" line when it has been quiet for a minute.
  `agent-sh run --status [id]` (and `/workflow status [id]`) shows each
  subagent of a run as queued, working, done or failed, with how long. A
  running run touches its `run.json` every 30 s, so other processes (or
  machines sharing the disk) can tell running from interrupted.
- Agent files accept `tools: none`.
- Workflow scripts: `pipeline(items, ...stages)` moves each item through the
  stages without waiting for the others, and `run()` takes `model`, `thinking`,
  `label`, and (for ad-hoc runs) `system`, so agents can be defined inline.
  Resume now identifies calls by where they sit in the script, so `map` items
  with several steps, and `pipeline`, resume correctly whatever order items
  finish in. Older journals still resume by call order.
- Workflow scripts: `race(items, fn, accept?)` keeps the first result that
  passes and cancels the other items' subagents, and `agent(name)` returns a
  handle whose `ask()` turns continue one conversation. Both resume: a race
  reruns only its recorded winner, and a conversation is restored from the
  journal. `runSubagent` takes `history` and returns `outMeta.messages`.

### Changed

- Node.js 22 is now the minimum (`engines: >=22`, for agent-sh and ashi).
  Node 18 and 20 have reached end of life. CI tests 22 and 24; publishing uses 22.
- The `scout` agent is now `explore` (the old name still works); `reviewer`
  and `worker` are no longer code-only. `verified-review` moved from the bundled
  workflows to `examples/workflows/`.

### Fixed

- A workflow subagent stopped by Ctrl-C or a deadline no longer counts as a
  finished run with its partial text.
- Token estimates count each image as a flat 1600 tokens instead of reading its
  base64 data as text. Two screenshots used to add ~94k phantom tokens and
  trigger auto-compaction far too early. The estimate after compaction now
  keeps the system-prompt and tools overhead, so before/after numbers compare.
- `grep` no longer splits an emoji or other surrogate pair when it truncates a
  long line; the lone half could make strict providers reject the next request
  (#276, thanks @firslov).
- Diffs of tab-indented files no longer overflow the terminal and leave
  colored bands under changed lines; tabs expand to 4-column stops (#273).
- A query failure's stack trace no longer prints over the TUI; it shows only
  under `DEBUG`. Codex mid-stream errors now carry the backend's message.

## [0.15.17] - 2026-09-26

### Fixed

- On Node 20.19+, single-file `.ts` extensions (e.g. `web-access`, and `ads`,
  which has no `package.json`) failed to load with "Cannot require() ES Module
  ... in a cycle", and `.ts` workflows using TypeScript syntax (including the
  bundled `review-loop` and `verified-review`) failed with "Unexpected token".
  Outside a `"type": "module"` package, tsx loads these files as CommonJS. The
  extensions dir now gets a `{ "type": "module" }` `package.json` if it has none,
  and workflows load from an `.mts`/`.mjs` copy.

## [0.15.16] - 2026-09-26

### Added

- Durable workflow runs: every run gets a folder under
  `~/.agent-sh/workflow-runs/` with a journal of completed subagent runs and a
  transcript per agent. `/workflow resume <id>` (or `run_workflow { resume }`)
  reruns the script and reuses journaled results while their inputs are
  unchanged. `/workflow runs` lists recent runs.
- Workflow `budget` (`budgetTokens` / `subagents.workflowTokenBudget`): a hard
  cap on subagent tokens, readable from the script.
- The `subagents` extension registers a `using-subagents` skill alongside
  `writing-workflows`: when to use each delegation tool, and how to run,
  resume and debug workflow runs.
- `writing-workflows` gains a Patterns section (adversarial and multi-angle
  verification, several-way search, dedupe in code, per-item pipelining,
  loop until nothing new, judge panel, completeness check, no silent caps), and
  a second bundled example, `verified-review`: three finders, dedupe, then three
  skeptics per finding.
- `runSubagent` takes `onMessage` (each message as it joins the conversation)
  and `shouldStop` (end after the current round of tool calls).
- `agent-sh -p [prompt]` runs one prompt without the shell or TUI, prints the
  reply and exits (1 on an agent error, 130/143 on SIGINT/SIGTERM). Piped stdin
  is appended to the prompt (`--no-stdin` skips it) and tool calls are listed
  on stderr. `--print=<text>` takes a prompt that starts with `-`. `--output json`
  prints one event per line (`text`, `tool_start`, `tool_output`, `tool_end`,
  `usage`, `error`, a final `done`) for scripts and tests.
- The bundled `subagents` extension (now a directory, `agent-sh install
  subagents`) runs named agents defined in markdown (bundled `scout`,
  `reviewer`, `oracle`, `worker`, `delegate`, overridable from
  `~/.agent-sh/agents/` and `<project>/.agent-sh/agents/`), fans out parallel
  `tasks`, and streams per-step progress. `/agents` lists them.
- Subagent workflows: a single `.ts`/`.js` file in `~/.agent-sh/workflows/` or
  `<project>/.agent-sh/workflows/` coordinates subagents with ordinary code
  (`run`, `all`, loops, branches). `run({ ..., schema })` resolves to validated
  data, which the agent submits through a `submit_result` tool, so loops can
  exit on real values. `all()` resolves a failed run to `null`. Run with `/workflow
  <name> <args>` (handed to the main agent), the `run_workflow` tool, or `-p`.
  Project workflows run only after `/workflow trust <name>`, and editing one
  revokes trust. Bundled example: `review-loop`.
- Background subagents: `background: true` on `spawn_agent` or `run_workflow`
  returns at once. Status is shown in dynamic context each request, results
  come back through the `subagent_jobs` tool, and an idle agent is woken with a
  short note when a run finishes unread (`backgroundWake`). `/jobs` lists and
  cancels runs.
- `agent:pending-work` / `agent:pending-work-changed` let extensions report
  work still in flight between turns; `agent-sh -p` now exits only when no turn
  is running and none is pending.

### Fixed

- The `subagents` example never registered its tool (it read a nonexistent
  `ctx.llmClient`), and its parent-history handoff used a pipe nothing handles.
  Subagent tool calls now also go through `adviseTool` wrappers such as
  secret-guard, which `runSubagent` previously bypassed.

## [0.15.15] - 2026-09-25

### Added

- `context:snapshot` takes `skipTokens`, for callers that only want the message
  list and would otherwise pay for a full-conversation token estimate and throw
  the number away. `activeTokens` comes back 0. Callers that omit it are
  unaffected.
- `runSubagent` accepts `reasoningParams`, forwarded verbatim into every stream
  call the same way the main loop threads them, so delegated work can run at the
  reasoning effort resolved for the session instead of the provider default.
- `runSubagent` accepts an `outMeta` out-object reporting `tokensUsed`,
  `mutatingToolExecuted` and `degraded`. The return value stays a plain string.
  `mutatingToolExecuted` is set before the tool runs, so a tool that throws
  mid-write is still reported, and `tokensUsed` is kept current as the run goes
  rather than only on a clean return — both matter to a caller deciding whether
  a failed run is safe to retry. `reasoningParams` is merged under the core
  request fields, so it cannot displace `messages`, `model` or `signal`.

### Fixed

- `zai-coding-plan` is registered in `KNOWN_PROVIDERS`, so `ZAI_API_KEY` in the
  environment satisfies the provider gate. The provider was implemented and
  activated but absent from the only list `resolveApiKey()` consults, so the CLI
  refused to start with "no LLM provider configured". The startup hint now
  derives its env-var list from that same source instead of a hardcoded copy
  that had gone stale.
- A subagent that runs out of iterations says so, appending the same kind of
  note the budget path already did. It previously ended the loop silently and
  returned partial progress that read like a clean finish.

## [0.15.14] - 2026-09-22

### Added

- Mid-turn steering. `agent:steer` adds a message to the turn already running:
  ash injects it at the next loop boundary — after the running tool batch has
  landed in full (parallel calls included) and before the model is asked for the
  next set of tool calls — instead of holding it until the turn ends. A message
  steered in while the final answer streams keeps the loop going for one more
  round rather than sitting unanswered in history, and one left over when a turn
  is cancelled is handed back instead of replayed. With no turn in flight it
  behaves like `agent:submit`.
- `agent:steer-cancel` unqueues the most recent steering message.
  `agent:steer-queued`, `agent:steer-consumed` and `agent:steer-dropped` report
  the queue so a frontend can render it; a consumed message is also announced
  with the usual `agent:query` and `conversation:message-appended`, so it
  displays and persists like any other user message.

### Changed

- ashi: a message typed during a turn now steers that turn instead of waiting
  for `agent:processing-done`. The `↳ queued:` line and Up-to-unqueue behave as
  before. Cancelling a turn puts the first queued message (with its images) back
  in the input and discards any others with a notice. Backends that do not
  handle `agent:steer` — the claude-code, opencode and pi bridges — keep the
  previous drain-on-turn-end behavior.

## [0.15.13] - 2026-09-18

### Fixed

- A query submitted while another one was still finishing is cancellable again.
  The finishing query cleared the shared abort controller unconditionally, wiping
  the one the follow-up had just installed, so `agent:cancel-request` became a
  no-op for that whole turn — Esc did nothing at all while a tool kept running.
  Frontends that drain a queued message on `agent:processing-done` (ashi) hit
  this whenever a follow-up was typed during a turn.

## [0.15.12] - 2026-09-17

### Fixed

- Custom providers declared under `providers` in `settings.json` now pick up keys
  stored with `agent-sh auth login <id>`. Previously only an `apiKey` in
  `settings.json` was read, so the provider stayed hidden even though
  `auth list` reported it as configured.
- Settings-declared model `modalities` for hand-configured (openai-compatible)
  providers are no longer dropped when merged with the provider's built-in
  catalog capabilities. Purely hand-configured providers previously never
  exposed their modalities through `agent:get-models`.

## [0.15.11] - 2026-08-30

### Added

- DeepSeek: `deepseek-v4-flash-vision-exp`, a multimodal V4 variant that accepts
  images alongside text (1M context, reasoning with echoed thinking). The two
  existing V4 models are untouched and stay text-only.
- Z.AI Coding Plan: `glm-5.3` and `glm-5.3-flash`, both with a 1,048,576-token
  context window. `glm-5.3-flash` is natively multimodal and accepts images.

### Changed

- Z.AI Coding Plan's model list now matches the GLM Coding Plan documentation.
  `glm-5.1` and `glm-4.5-air` are gone, and `glm-5-turbo`'s context window is
  corrected from 200,000 to 204,800. The default model moves from `glm-5.1` to
  `glm-5.3`. A persisted `/model` selection pointing at a removed id will need
  reselecting.

### Fixed

- The OSC 7 cwd sequence no longer shells out to `hostname`, which isn't
  installed everywhere — on Arch it ships in the optional inetutils package, and
  without it every prompt printed
  `__agent_sh_precmd:1: command not found: hostname`. Each shell's own host
  variable is used instead: `$HOST` (zsh), `$HOSTNAME` (bash), `$hostname`
  (fish). That also drops one subprocess per prompt. The host portion of OSC 7
  is advisory — the output parser matches `file://[^/]*` and consumes only the
  path — so a shell that leaves the variable empty is still handled correctly.
- Z.AI Coding Plan: reasoning level `off` on `glm-5.3-flash` no longer sends
  `{ thinking: { type: "disabled" } }`, a shape that model rejects because its
  `thinking.type` accepts only `"enabled"`. On that model `off` now maps to an
  enabled block at low effort; every other GLM model still disables thinking
  outright.

## [0.15.10] - 2026-07-12

### Fixed

- Subagents no longer destabilize the parent agent's prompt cache. The
  subagent runner returned its entire multi-iteration transcript, which the
  parent appended as a single tool_result; on long runs this bloated the
  parent's context enough to trip auto-compaction, rewriting the cached
  prompt prefix and cold-starting the provider's prompt cache. Subagents now
  return only their final assistant message. Live tool events are unchanged,
  so intermediate steps still render.

## [0.15.9] - 2026-06-14

### Fixed

- Floating panel (overlay agent): tool output with CRLF line endings (e.g.
  ssh's stderr warnings) no longer renders as staircased, left-truncated
  lines inside the panel. The trailing `\r` survived into panel content
  rows and repainted each composited row from column 0; panel rows now
  strip cursor-moving control bytes (keeping colors), and the TUI's
  command-output splitter treats `\r\n` as a line break.
- Shell frontend: pasting multibyte text (e.g. Chinese) no longer corrupts
  characters into `�` when the paste spans multiple stdin chunks. The stdin
  reader decoded each chunk independently, tearing UTF-8 sequences at chunk
  boundaries; it now decodes statefully across chunks.
- Shell frontend: a pasted multi-line query starting with `/` (e.g. a file
  path) is now sent to the agent instead of being misparsed as a slash
  command. Only single-line queries dispatch as commands.
- Shell frontend: multi-line queries no longer corrupt the input history
  file. Entries are stored with newlines escaped, so a multi-line paste
  recalls as one history entry instead of splitting into several bogus ones.
- Shell frontend: multi-line bracketed pastes keep their line breaks on
  terminals that send pasted newlines as `\r` (xterm convention — iTerm2,
  Terminal.app). The paste accumulator deleted `\r` instead of normalizing
  it to `\n`, silently joining the paste into one line. Ghostty/kitty
  (verbatim `\n`) were unaffected.

## [0.15.8] - 2026-06-10

### Added

- OpenRouter requests now send an `x-session-id` header keyed on the frontend's
  resume-stable session id, pinning sticky provider routing so prompt caches stay
  warm across turns — including after compaction rewrites the opening messages,
  the case OpenRouter's default message-hash routing misses. Wired through a new
  per-provider `requestHeaders` endpoint hook (scoped to OpenRouter only) and a
  `session:current-id` handler the frontend supplies; absent that handler no
  header is sent.
- `latex-images` extension now renders inline `$…$` math as inline images under
  the ashi frontend on kitty/Ghostty terminals, flowing within wrapped markdown
  text (bold/italic and text selection preserved). Display `$$…$$` math is
  unchanged. Inline detection follows pandoc's `$…$` delimiter rules so prose,
  currency (`$5 and $10`), and inline code spans don't false-match. Inline
  rendering is gated on the terminal's kitty Unicode-placeholder support; other
  terminals leave inline `$…$` as text.
- ashi pi-tui renderer: markdown can host inline images via the kitty Unicode
  placeholder protocol. Producers register a PNG (`ashi:inline-image:register`)
  and embed the returned id as a sentinel; the renderer transmits the image
  out-of-band and flows it inline as width-correct placeholder cells.

### Fixed

- ashi user shell: the command label shown above each `!` command's output could
  be the *previous* command (e.g. an `ls` rendered as the preceding `cd`). ashi
  composes and sends the command itself, but the label was reconstructed from
  the shell's echoed text instead. It now displays the exact line ashi wrote to
  the pty (threaded through the pending-intent queue), which is also what's
  recorded for the agent's context. Shell markers are still used to capture
  output and detect command boundaries — only the command text no longer
  round-trips through the shell.
- Bash preexec hook (non-ashi shell frontend): the command text recovered for
  the agent's context derived from `history 1`, which goes stale when the user's
  `PROMPT_COMMAND` reloads history (`history -c`/`-r` for cross-session sharing).
  It now falls back to `$BASH_COMMAND` whenever the history entry doesn't match
  the command bash is about to run, keeping the full typed line (pipelines,
  history-recalled commands) in the common case. zsh and fish were unaffected
  (they read the exact command from preexec `$1`/`$argv`).

## [0.15.7] - 2026-06-07

### Added

- `LICENSE` file (MIT) — matches the license declared in `package.json` and the
  README badge, which previously linked to a missing file.
- `AGENT_SH_DEFAULT_CONTEXT_WINDOW` environment variable overrides the 60k
  fallback context window used when neither the model nor settings declares one
  (a positive integer; ignored otherwise).

### Changed

- Event bus now isolates listener faults. A throwing subscriber or transform no
  longer propagates out of `emit` (which could abort an in-flight turn) or stop
  sibling listeners — each callback site (fire-and-forget listeners, the `onAny`
  tap, and the sync/async transform pipes) is wrapped individually. Faults route
  through a host-installable reporter; the kernel surfaces them on the universal
  `ui:error` channel (and to stderr under `DEBUG`) instead of throwing or
  silently swallowing.

- Shell-mode markdown now uses a truecolor theme matching the ashi frontend
  (gold headings, teal inline code and list bullets, blue underlined links, gray
  blockquote bars and horizontal rules) instead of the terminal's 16-color
  palette, so it reads consistently across terminal profiles. Adds dedicated
  `md*` slots to the color palette.
- Floating panel (overlay extensions): Up/Down arrows and the scroll wheel now
  scroll the transcript in the input/idle phase, matching their behavior while
  the agent is working. Previously they navigated input history, so after a
  reply there was no way to scroll back through it (the panel owns its alt
  screen, where terminals route the wheel through arrow keys). Input history
  moved to Ctrl+P / Ctrl+N; PageUp/PageDown still page-scroll.
- `conversation_recall` search now treats the query as a real regex (e.g.
  `foo|bar`), falling back to literal matching only when the pattern is invalid;
  it was previously always escaped to a literal. `browse` and `search` also
  accept `offset`/`limit`, so results past the first page are now reachable.
- Auto-compaction now reports on success (`(auto-compacted: ~X → ~Y tokens,
  evicted N)`) and stays silent on a no-op, inverting the previous behavior
  where only the "nothing to evict" failure was surfaced — so a compaction that
  silently shrinks context is now visible.

### Fixed

- Bash/tool output no longer corrupts multibyte UTF-8 (e.g. CJK text, emoji).
  The executor decoded each stdout/stderr chunk independently with
  `Buffer.toString("utf-8")`, so any character whose bytes straddled a chunk
  boundary became replacement characters (`�`). Each stream now decodes through a
  `StringDecoder` that holds an incomplete trailing sequence until the next
  chunk. This corrupted the agent-visible tool result too, not just the display.

- ashi: a single pathologically wide line in bash/tool output (minified HTML,
  one-line JSON) no longer wraps across the whole viewport. The preview clamped
  the number of lines but not their width, so one 2000-column line counted as a
  single line yet soft-wrapped over dozens of rows. Each previewed line is now
  truncated to the body width with an `…`; expanding still shows full lines and
  the agent always receives the untruncated output.

- ashi: the footer's compaction counter (`⊟ N`) now resets when you start a new
  session, resume, or fork a branch. The count is a frontend-local tally
  incremented on each `conversation:after-compact`; `rebuildChat()` — the reload
  path for every session/branch switch — cleared the other per-conversation view
  state but left this one, so a fresh session kept showing the previous session's
  count.

- ashi: a successful compaction no longer desyncs the capture index→id map and
  aborts the next auto-compaction with "kept-message has no on-disk entry". The
  kept messages and their on-disk entry ids are now taken from a single
  `buildBranchWithIds()` rebuild, instead of replacing the conversation from
  `buildMessages()` and re-deriving the ids by index — the two could drift,
  leaving a kept slot with a null id that failed the next compaction's lookup.

- ashi: an assistant message whose text ends with a blank line no longer renders
  a stray empty row before the following tool call. Some models emit trailing
  newlines after their reply text, and the markdown renderer turned a trailing
  blank line into a visible row — doubling the gap before tool calls. Trailing
  whitespace is now stripped from the assistant buffer for display; blank lines
  between sections are preserved.

- Shell-mode tool output no longer interleaves when a batch runs read-only
  tools in parallel. Their start/complete events arrive interleaved (e.g. two
  reads and a search all start, then complete in any order), and the renderer
  streamed each line as its event arrived — so results landed under the wrong
  header, a dimmed `read (cont.)` block relisted files, and a search result
  could appear under a `read` header. Read-only tools in a multi-tool batch are
  now buffered and rendered as one contiguous block per group, in dispatch
  order, the moment the group's members return — each file carrying its own
  inline `✓`/`✗` result. Single-tool turns and sequential mutating/streaming
  tools (bash, edit) still render live.

- The `openai-compatible` provider now reads each model's context window from the
  `/v1/models` catalog — llama.cpp's `meta.n_ctx` and vLLM's `max_model_len` —
  instead of keeping only the id. Local llama.cpp/vLLM models previously fell back
  to the 60k default, which also drove auto-compaction to trigger far earlier than
  the server's real window. Servers that expose neither field are unaffected.

- Rolling-history prefetch now runs after the agent backend activates, fixing a
  race where prior-session context was silently dropped on new sessions.
- `conversation_recall` tool description now accurately describes the store as a
  persistent cross-session memory rather than "evicted conversation turns".
- The `command-suggest` tool is no longer presented to the model when no shell
  frontend is attached, so the agent won't suggest shell commands that can't be
  staged at the prompt.

### Documentation

- Audited the README and `docs/` against the source and corrected stale content:
  the built-in provider list, the ash system-prompt structure, the tool-output
  truncation threshold, a deleted shared utility, three nonexistent agent-loop
  handlers, the `modeInstruction` input-mode field, the `RenderSurface`
  interface, and the shell redraw lifecycle hook.
- Expanded the model-configuration guide to document every per-model capability
  (`contextWindow`, `maxTokens`, `modalities`, `reasoning`, `echoReasoning`) and
  the provider-level fields; refreshed all example model names to current
  open-weight models (deepseek-v4-flash, gemma4, mimo).

## [0.15.6] - 2026-06-04

### Added

- `agent-sh/skills` entry point exposing `discoverGlobalSkills()` and
  `invalidateGlobalSkillsCache()`, so downstream tools can discover and
  invalidate installed skills without reimplementing the filesystem scan.
- `command-suggest` example extension: stages an agent-suggested shell command
  at the user's prompt after the response finishes, ready to edit or run with
  Enter instead of being copy-pasted.

### Changed

- `ToolDisplayInfo.kind` is now optional. A tool that sets a self-describing
  `icon` can omit it, and the TUI then renders icon + detail with no verb —
  previously every tool was forced to show one of read/write/execute/search.

### Removed

- Stale `agent-sh/agent/history-file` subpath export. Its source was deleted, so
  a clean build never produced the target and the export resolved to a missing
  module in published tarballs.

### Fixed

- Diff rendering (edit/write previews) now wraps long lines across rows instead
  of truncating them with an ellipsis, so the full changed line is always
  visible. `wrapLine` also hard-breaks an over-long token (long identifier, URL)
  that first appears mid-line, which previously overflowed the wrap width.
- Inline word-level emphasis in diffs now applies to long (paragraph-length)
  lines too. The token-LCS that highlights changed words was skipped past a
  ~220-token-per-side cost guard, leaving the whole line a flat tint; it now
  anchors the shared prefix/suffix and diffs only the changed middle, so long
  edits still show what actually changed.
- Diff line numbers in shell-mode previews are now colored by line type (red
  for removed, green for added, dim for context) instead of a uniform dim. A
  single gutter mixes old-file numbers (deletions) with new-file numbers
  (additions/context), so the uncolored column read as a confusing
  non-monotonic sequence; the color now signals which file each number refers
  to, matching how the ashi frontend already renders them.

## [0.15.5] - 2026-06-04

### Changed

- Shell environment capture is cached on disk, keyed on the shell and the
  mtimes of its rc files. Launch previously sourced the user's interactive
  config twice — once to snapshot env vars, again in the interactive shell —
  paying the full rc cost (oh-my-zsh, nvm, conda, …) on each. Repeat launches
  now reuse the snapshot and skip the redundant sourcing (~1s+ on heavy
  configs); editing an rc file invalidates the cache. Set
  `AGENT_SH_SHELL_ENV_NOCACHE=1` to force a fresh capture.

## [0.15.4] - 2026-06-03

### Added

- `diffText` palette slot — the foreground color for diff row text, overridable
  via `setPalette()`.

### Changed

- Diff rows render the `+`/`-` sigil in color but the line text in a readable
  foreground (the new `diffText` slot), fixing the low-contrast red-on-maroon /
  green-on-green text.
- Diffs group git-style — the whole removed run, then the whole added run —
  instead of interleaving removed and added lines one by one.
- Changed tokens are no longer bold; the row tints and changed-token emphasis
  backgrounds are softened.
- The `openai-compatible` provider now emits the `reasoning_effort` shape
  (`"none"` when thinking is off), so `thinkingLevel: "off"` actually disables
  reasoning on local servers that honor it instead of sending no parameter.
  Override with `reasoningShape` or a user extension for servers wanting a
  different disable token.

## [0.15.3] - 2026-06-03

### Fixed

- The settings provider overlay is now rebuilt on every `agent:providers:changed`
  event, so a host `reloadSettings()` picks up `apiKey` / `baseURL` edits (and
  added or removed providers) without a process restart. Previously it was read
  once at load and went stale, so a changed key took effect only after a restart.
- `agent:tool-output-chunk` now carries `toolCallId`, so streamed tool output
  routes to the producing tool's display. Read-only tools run as a parallel
  batch, so with positional routing each tool's streamed output landed in the
  most-recently-started tool's body — concurrent calls cross-rendered. Frontends
  that ignore the field still work (they fall back to most-recent).

## [0.15.2] - 2026-06-02

### Added

- `agent:tools:visible` — a filter point on the assembled tool list as the model
  sees it, applied after `getTools()`, so a frontend or extension can restrict
  the model's tools without affecting tool lookup, execution, or tool bridges
  (which need the full list). Inert by default.
- `system-prompt:identity` — a handler for the system prompt's identity section
  (defaulting to the kernel identity), so a frontend or app can replace the
  identity without overriding the whole `system-prompt:build`. Inert by default.

## [0.15.1] - 2026-06-01

### Fixed

- The published package now ships `docs/` and `src/`, so the system prompt's
  `STATIC_GUIDE` pointers (agent-sh docs + source) resolve in npm installs
  instead of dead-ending and sending the agent hunting.

## [0.15.0] - 2026-06-01

### Changed

- **Breaking — model-selection surface renamed.** `AgentMode` is now `Model`: a
  serializable identity + capabilities, with `provider` required and the `model`
  field renamed to `id`. The credentials (`apiKey`/`baseURL`) and the
  reasoning/cache closures moved out of the model into a new internal
  `ModelEndpoint`, resolved by `(provider, id)` via `agent:resolve-endpoint`.
  - Handlers: `agent:get-modes` → `agent:get-models`, `agent:get-mode` → `agent:get-model`.
  - Events: `agent:modes-changed` → `agent:models-changed`; `config:switch-model`
    payload `{ model }` → `{ id, provider }`; `config:get-models` entries are now
    full `Model[]` (`.model` → `.id`, plus capability fields).
  - Silent-breaking at runtime for unmigrated extensions (string-keyed handlers /
    loose bus payloads); no end-user behavior change. Warrants a minor bump.
    Migration guide: [#234](https://github.com/guanyilun/agent-sh/pull/234).
