/** Events owned by the shell subsystem. */
declare module "../core/event-bus.js" {
  interface BusEvents {
    "shell:command-start": { command: string; cwd: string };
    "shell:command-done": {
      command: string;
      output: string;
      outputRaw: string;
      cwd: string;
      exitCode: number | null;
    };
    "shell:cwd-change": { cwd: string };
    "shell:foreground-busy": { busy: boolean };
    "shell:agent-exec-start": Record<string, never>;
    "shell:agent-exec-done": Record<string, never>;

    /** Mark the next user-emitted shell command as excluded from <shell_events>. */
    "shell:user-exec-exclude-next": Record<string, never>;

    "shell:pty-data": { raw: string };
    "shell:pty-write": { data: string };
    /** Stage a command at the next shell prompt (empty clears it). */
    "shell:queue-command": { command: string };
    "shell:pty-resize": { cols: number; rows: number };

    "shell:host-write": { data: string };

    "shell:buffer-request": Record<string, never>;
    "shell:buffer-snapshot": {
      text: string;
      altScreen: boolean;
      cursor: { x: number; y: number };
    };

    "shell:stdout-hold": Record<string, never>;
    "shell:stdout-release": Record<string, never>;
    "shell:stdout-show": Record<string, never>;
    "shell:stdout-hide": Record<string, never>;

    /** Sync pipe: handled=true suppresses default redraw. */
    "shell:redraw-prompt": {
      cwd: string;
      kind: "fresh" | "redraw";
      handled: boolean;
    };

    /** Async pipe: extension → user's PTY. */
    "shell:exec-request": {
      command: string;
      output: string;
      cwd: string;
      exitCode: number | null;
      done: boolean;
    };

    /** The shell finished drawing its prompt (the OSC 9998 marker). */
    "shell:prompt-ready": Record<string, never>;

    "input-mode:register": import("./host-types.js").InputModeConfig;
    /** The user opened mode `id` with `key` (a trigger or an alias): the folder its prompt works in is taken now. */
    "input-mode:activate": { id: string; key: string };
    /** Take the mode `id` back: its trigger and aliases open nothing until
     *  a mode registers them again (agent modes after /settings keys changed a key). */
    "input-mode:unregister": { id: string };
    /** `!command` or `!!command` typed in a mode with shellEscape: the command,
     *  without the marks, was sent to the shell prompt (it has not finished yet). */
    "input-mode:shell-command": { id: string; command: string };
    /** A query was handed to input mode `id`: `promptIcon` is the icon the
     *  prompt showed (an alias: the key it was opened with) and `color` its
     *  SGR colour, so what is drawn for the query can carry the same sign. */
    "input-mode:query": { id: string; promptIcon: string; color: string };
    /** A question of the `>>` prompt goes to two agents: emitted right before
     *  its agent:submit (with `compare`), so the view that draws both can take
     *  the turn over. `first` and `second` are the models' names as the prompt
     *  shows them. Not emitted when the question is refused. */
    "compare:turn": { query: string; first: string; second: string };
    /** The agent mode the user sees now: its prompt is open, or a turn asked
     *  from it runs. `sign` is the icon its prompt shows (an alias: the key it
     *  was opened with), `label` its name when it has one of its own; null at
     *  the shell prompt. Said only when it changes. */
    "input-mode:shown": { mode: { sign: string; label?: string } | null };
    /** Open the mode and submit `query` in it, as if typed. Ignored unless
     *  the shell prompt is idle and empty and no agent turn is running. */
    "input-mode:run": { id: string; query: string };
    /** The ← picker in the prompt closed keeping its changes: write them to
     *  settings.json (`agentModes[key]`), only the fields that changed. */
    "agent-modes:save": {
      key: string;
      access?: "rw" | "r" | "j" | "t";
      history?: boolean;
      thinking?: string;
      /** The Claude Code agent the key runs as; "" is none (the setting is removed). */
      agent?: string;
      web?: boolean;
      model?: { backend: string; id: string; provider?: string };
      preset?: string;
    };
    "input:keypress": { key: string };
    /** Text typed while an agent turn runs: what Enter would hand to the
     *  agent as a steer (`text`), and how many queries no backend took and
     *  wait here for the end of the turn (`queued`). */
    "input:steer-draft": { text: string; queued: number };
    "input:intercept": { data: string; consumed: boolean };
    "input:redraw": Record<string, never>;

    "compositor:write": { stream: string; text: string };

    /** Sync pipe: extensions append items. */
    "autocomplete:request": {
      buffer: string;
      /** "/backend" or null if not a command. */
      command: string | null;
      /** Text after the command name, or null. */
      commandArgs: string | null;
      /** `active` marks the current setting among a command's choices;
       *  `menu` marks a level of a command's menu (its next level opens on
       *  Enter), `edit` a pick that leaves the rest to be typed. */
      items: { name: string; description: string; active?: boolean; menu?: boolean; edit?: boolean }[];
    };
  }
}

export {};
