/**
 * Interactive follow-up (the `f` picker switch, `followUp: "interactive"`).
 *
 * A command from an agent mode — typed there as `!command`, or staged by its
 * agent with suggest_command and run by you — is watched. When it finishes
 * and the mode is interactive, the mode opens again and asks the agent to
 * explain the result and suggest the next command; the output reaches it
 * through <shell_events>. Only the very next command counts, so the agent
 * never pops up late. That command is not compared with the watched one:
 * bash reports aliases expanded (`ls --color=tty`), and you may have
 * edited a staged command before running it.
 */
import type { EventBus } from "../core/event-bus.js";

/** After the prompt is drawn, let the rest of it (right prompt, cursor
 *  moves) reach the terminal before the mode's prompt is drawn over it. */
const SETTLE_MS = 50;

export function followUpQuery(command: string, exitCode: number | null): string {
  const status = exitCode === null ? "" : ` (exit ${exitCode})`;
  return `I ran \`${command}\`${status}. Explain the result and suggest the next command.`;
}

const normalize = (command: string): string => command.replace(/\n/g, " ").trim();

export interface FollowUps {
  /** An agent turn of mode `id` is starting: a command it stages is the mode's. */
  turn(id: string): void;
  /** Stop watching (the modes are registered again). */
  dispose(): void;
}

export function watchFollowUps(bus: EventBus, interactive: (id: string) => boolean): FollowUps {
  let turnMode: string | null = null;
  /** `typed`: from `!command`, so its text is exactly what you wrote. */
  let watch: { id: string; command: string; typed: boolean } | null = null;
  let due: { id: string; query: string } | null = null;

  const offs: Array<() => void> = [];
  const on: EventBus["on"] = (event, fn) => {
    bus.on(event, fn);
    offs.push(() => bus.off(event, fn));
  };

  on("agent:processing-done", () => { turnMode = null; });
  on("shell:queue-command", ({ command }) => {
    watch = turnMode && command.trim() ? { id: turnMode, command: normalize(command), typed: false } : null;
  });
  on("input-mode:shell-command", ({ id, command }) => {
    watch = { id, command: normalize(command), typed: true };
  });
  on("shell:command-done", ({ command, exitCode }) => {
    const watched = watch;
    watch = null;
    // A staged command is named as it ran (you may have edited it).
    due = watched && interactive(watched.id)
      ? { id: watched.id, query: followUpQuery(watched.typed ? watched.command : normalize(command), exitCode) }
      : null;
  });
  // The prompt marker that ends a command comes before the prompt is drawn;
  // the mode opens once the shell is back at a finished prompt.
  on("shell:prompt-ready", () => {
    const next = due;
    due = null;
    if (next) setTimeout(() => bus.emit("input-mode:run", next), SETTLE_MS);
  });

  return {
    turn(id) { turnMode = id; },
    dispose() { for (const off of offs.splice(0)) off(); },
  };
}
