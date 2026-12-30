# Errors found by the scan of 2026-12-30

25 scans by Mistral 5 Flash read the whole project and reported 138 errors. Each
one was checked against the code: 134 hold up, 4 were wrong. The eight worst in
agent-sh itself are fixed (see the changelog). This is what is still open, worst
first. Delete an entry when it is fixed, and the file when it is empty.

The line numbers are those of commit `be16019e`, before the eight fixes.

## 1. High

In agent-sh itself, found while cleaning a command's output:

- `src/shell/shell.ts:170`, `src/extensions/command-suggest.ts:58` Security: a staged command with a `\r` in it runs without your Enter. `suggest_command` replaces only `\n`. Tested at the `?` prompt, in fish and bash: everything before the `\r` ran, though `?` is read-only. At `>` the command waits, but the `\r` hides its first part. Every control character should go, for the shell and for the line that shows the command.

Only for users of an example extension (`examples/extensions/`):

- `interactive-prompts.ts:110` The permission prompt can show another file than the one that is written.
- `ash-scheme/index.ts:1854` Security: `scheme_eval` writes and runs commands in read-only and jailed runs.
- `ash-scheme/index.ts:459` After the timeout the program goes on and still writes.
- `ash-scheme/index.ts:104` A saved procedure with a docstring is broken in the next session.
- `ash-acp-bridge/src/index.ts:369` The client sees no output of read, grep, glob, ls, edit and write.
- `ashi/src/session-commands.ts:23` `/new`, `/resume`, `/fork` during an answer mix it into the other session.
- `ashi-ink/src/ink-renderer.tsx:432` Each bash, edit or write call crashes: `setExpanded` is missing.

## 2. Medium, in agent-sh itself

Security

- `src/agent/jail-harness.ts:83` A hook script with a space in its path is not protected.
- `src/agent/jail.ts:631` A protected file is deleted instead of moved to quarantine when the project is on another file system.
- `src/shell/key-setup.ts:482` `/settings keys <key> web default` says "saved", but changes nothing when the jail has other options.
- `src/agent/extensions/codex-provider/auth.ts:208` The error path of the login does not check `state`.
- `src/utils/shell-output-spill.ts:22,41` Saved shell output is readable for all users of the computer. Medium/low.

Lost or wrong data

- `src/agent/tools/edit-file.ts:96` Mixed line endings are unified at each edit.
- `src/agent/tools/edit-file.ts:100` An empty `old_text` is accepted and damages the file.
- `src/core/settings.ts:570` Two terminals that save settings at once: one change is lost.
- `src/utils/message-utils.ts:30` A question with an image loses the dynamic context, in inline mode all tools.
- `src/agent/agent-loop.ts:2099` A waiting message is dropped as "cancelled" at a limit or a failure. Medium/low.
- `src/shell/output-parser.ts:36` Shell markers split over two reads are lost: command end, prompt, folder.
- `src/shell/output-parser.ts:172` The first output line is dropped when it contains the command (`ls` and `ls-data.csv`), so the agent does not see it. Medium/low.
- `src/agent/subagent.ts:127` No compaction after a context overflow when the window of the model is unknown. Medium/low.
- `src/agent/subagent-compaction.ts:46` A very large last result: the whole run is cut away. Low/medium.

Crashes, leaks, wrong behaviour

- `src/agent/agent-loop.ts:315` Each backend switch keeps an old loop with its whole conversation in memory.
- `src/core/event-bus.ts:281` An async pipe listener that fails ends the process.
- `src/core/event-bus.ts:279` A listener that removes itself makes the next one be skipped.
- `src/core/extension-loader.ts:381` Two extensions with the same file name replace each other silently.
- `src/shell/input-handler.ts:1058` An extension that throws in `onSubmit` ends agent-sh. Low/medium.
- `src/utils/line-editor.ts:155` Text and Enter in one read, or Esc and Enter, become a paste; Enter is lost.
- `src/utils/line-editor.ts:551` The cursor stops inside an emoji, Backspace leaves half of it.
- `src/shell/side-panels.ts:338` Enter twice at the start of `/side` starts two sides.
- `src/utils/stream-transform.ts:64` An unclosed `$$` is doubled at the end. Medium/low.
- `src/utils/markdown.ts:59` Joined emoji are split when a line wraps.
- `src/utils/tool-display.ts:128` Tool lines are cut inside an emoji. Medium/low.
- `src/utils/floating-panel.ts:1069, 1081, 413` Cursor moves are not drawn, a redraw is eaten, wide characters overflow.
- `src/cli/args.ts:108`, `run.ts:30` `--model=x` is dropped silently.
- `src/cli/index.ts:90` `run --status` wants a provider. Medium/low.
- `src/cli/install.ts:230` Old links stay in `~/.agent-sh/bin`. Low/medium.
- `src/agent/providers/openai-compatible.ts:18` "no-key" hides the saved key.
- `src/agent/skills.ts:37` Quotes and comments stay in skill names, `/skill:<name>` fails.
- `src/shell/agent-modes.ts:599` A bridge that starts late does not get its preset. Medium/low.
- `src/agent/tools/read-file.ts:134` An offset of 0, below 0 or after the end is not refused. Medium/low.
- `src/extensions/theme.ts:17`, `output-mode.ts:63` Ignore the isolated settings of a host (library users).
- `src/shell/strategies/zsh.ts:30` The user's `.zshenv` and `.zprofile` are not read.

## 3. Medium, only for users of an example extension

- `pi-bridge/index.ts:519` The `tool_end` line is missing in `--output json`.
- `pi-bridge/index.ts:655, 775` Error and end are sent twice when pi dies early.
- `subagents/index.ts:274` The same resume id twice at once: one conversation is lost.
- `ash-scheme/index.ts:441, 1570, 1623, 243, 452` Mixed output, line numbers in copied files, hidden errors, lost context lines, characters.
- `ashi/src/cli.ts:269` With `--backend claude-code` no session is saved, `-c` crashes.
- `ashi/src/cli.ts:152` `/a/b-c` and `/a/b/c` share one session folder.
- `ashi/src/renderers/pi-tui/schema-mount.ts:136, 34` The run time is never shown; unfinished tools stay in memory. Medium/low.
- `ash-acp-bridge/src/index.ts:361` Output of parallel tools is mixed.
- `questionnaire.ts:243` Empty options crash at Enter.
- `tmux-pane.ts`, `overlay-agent.ts`, `latex-images.ts` Leave things behind at `/reload`. Medium/low.
- `sandbox/guard.ts:71` Security: `rm -rf <allowed> <not allowed>` passes, only the first path is checked.
- `secret-guard.ts:75` Security: `--output json` prints the secret.
- `user-shell.ts:116` "Command executed." for a command that never ran.
- `peer-mesh.ts:87, 84` Security: the socket has no protection of its own; a failed start is still announced. Medium/low.

## 4. Low

- `src/extensions/file-autocomplete.ts:42` `@/et` lists the current folder instead of `/`.
- `src/utils/diff.ts:216` `$&` in the new text is expanded in the diff that is shown; the file is right.
- `src/agent/tools/grep.ts:135`, `glob.ts:58` A path that starts with `-` is read as a flag.
- `src/agent/tools/grep.ts:208`, `read-file.ts:145` "more lines" is one too high.
- `src/utils/executor.ts:165, 279` Cut output can end in half an emoji.
- `src/agent/jail-harness.ts:238` An IPv6 host in `egress` never matches.
- `src/agent/jail.ts:414` `/bin` also matches `/binary`.
- `src/cli/index.ts:252` SIGTERM and SIGHUP end with exit 0.
- `src/cli/extension-tree.ts:36` `^0.17` and `>=0.16.0` always count as satisfied.
- `src/utils/terminal-buffer.ts:117` Its timer and listeners are never released.
- `src/utils/floating-panel.ts:317, 890, 447, 868` A cache that only grows, scrolling reversed in very small panels, a cut background, an ignored return value.
- `src/extensions/file-autocomplete.ts:21` No completion below a folder with a space in its name.
- `src/extensions/slash-commands/index.ts:164` A section name with a space cannot be reached.
- `src/agent/skills.ts:28, 41` A last `---` without newline hides the skill; Windows line ends and folded texts.
- `src/agent/system-prompt.ts:62` A cache of 5 seconds, against `docs/agent.md:76`.
- `src/agent/index.ts:363` Compares the model without its provider.
- `docs/agent.md:116` Says skills are searched up to the git root; the code goes up to the home folder.
- `src/core/settings.ts:524, 613` A bare value in `settings.json` gives a TypeError; the key `__proto__`.
- `src/core/extension-loader.ts:10` `docs/extensions.md:69` promises `.cjs`, the loader skips it.
- `src/agent/tool-protocol.ts:325, 449` Lost newlines in inline mode; `0`, `false` and `""` count as missing.
- `src/utils/box-frame.ts:141, 84` Lines that are too wide lose their colour; the right title is never cut.
- `src/utils/tool-display.ts:329` `/project-other` is shown as `-other/file.ts`.
- `src/shell/input-handler.ts:150`, `tui-input-view.ts:247` Cursor and menu width with wide characters.
- `src/shell/input-handler.ts:1089` A waiting message can end up in a later mode. Plausible, not proven.
- `src/shell/side-panels.ts:454` A start that fails after Esc is never shown.
- `src/shell/key-setup.ts:474, 133` `access constructor` is accepted and gives write access; `"@": true` is shown as free.
- `src/shell/compare-view.ts:493` A refused `>>` question shows ✓ for a model that never ran.
- `src/shell/strategies/bash.ts:57` `PROMPT_COMMAND` as an array.
- `src/shell/output-parser.ts:108` ssh or an inner agent-sh changes the folder of the outer one.
- Examples: `ash-mcp-bridge/index.ts:124`, `pi-bridge/index.ts:218, 484`, `subagents/write-roots.ts:30, 10`, `tmux-pane.ts:219`, `tunnel-vision.ts:174`, `emacs-buffer.ts:42, 55, 71`, `wire-log.ts:18`, `ashi/src/renderers/pi-tui/schema-mount.ts:176`, `ashi-ink/src/ink-renderer.tsx:755, 65`, `ashi/src/compaction.ts:23`, `web-access.ts:108`, `sandbox/seatbelt.ts:17`, `rtk-proxy.ts:51`.

## 5. In rolling-history, which the CLI ships switched off

`strategy.ts:403, 106, 81`, `store.ts:274`, `recall.ts:69, 124`, `index.ts:36`

## 6. Wrong reports, not to be "fixed"

- `src/shell/edit-file.ts:64` The quoting of `'` is right (tested in bash and fish).
- `ashi/src/terminal-mode.ts:7` The terminal is put back at exit (tested).
- `tmux-pane.ts:213` The variable is always set before it is used.
- `acp-bridge/index.ts:198` An agent must send back the id it got, so text ids do not occur.
