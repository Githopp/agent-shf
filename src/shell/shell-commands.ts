/**
 * Commands of the shell's agent prompt that need the prompt itself:
 *
 *   /new, /clean, /fresh      a new conversation for the key you are in
 */
import type { EventBus } from "../core/event-bus.js";
import "../extensions/slash-commands/events.js"; // command:register

export interface ShellCommandDeps {
  bus: EventBus;
  /** Handler registry: input:new-conversation. */
  call: (name: string, ...args: unknown[]) => unknown;
}

export function registerShellCommands(deps: ShellCommandDeps): void {
  const { bus, call } = deps;

  const newConversation = (): void => {
    call("input:new-conversation");
    bus.emit("ui:info", { message: "(new conversation)" });
  };
  bus.emit("command:register", {
    name: "/new",
    description: "Start a new conversation: the agent forgets this one (ash keeps it under Esc)",
    handler: newConversation,
  });
  for (const name of ["/clean", "/fresh"]) {
    bus.emit("command:register", { name, description: "Same as /new", handler: newConversation });
  }
}
