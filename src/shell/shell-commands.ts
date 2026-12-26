/**
 * Commands of the shell's agent prompt that need the prompt itself:
 *
 *   /new, /clean, /fresh      a new conversation for the key you are in
 *   /system-prompt            ~/.agent-sh/AGENTS.md in the editor
 *   /prompt [file]            a key's prompt file (~/.agent-sh/prompts) in it
 *
 * The last two are sections of /settings too.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { GLOBAL_AGENTS_MD } from "../agent/system-prompt.js";
import { expandHome } from "../agent/tools/expand-home.js";
import type { SettingsSection } from "../extensions/slash-commands/events.js";
import { shownFolder } from "./agent-modes.js";
import { editFile, editorName, isPromptFileName, PROMPTS_DIR, promptFiles, type EditFileDeps } from "./edit-file.js";

export function registerShellCommands(deps: EditFileDeps): void {
  const { bus, call, settings } = deps;
  const editor = (): string => editorName(settings.get().editor);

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

  const systemPrompt: SettingsSection = {
    name: "system-prompt",
    order: 26,
    description: () => {
      const state = fs.existsSync(GLOBAL_AGENTS_MD) ? "" : " (none yet)";
      return `${shownFolder(GLOBAL_AGENTS_MD)}${state} — what ash is told in every conversation; opens in ${editor()}`;
    },
    menu: () => [],
    handler: () => editFile(deps, GLOBAL_AGENTS_MD),
  };

  // Before system-prompt in /settings: typed there, "prompt" matches both
  // names, and Enter takes the first.
  const prompt: SettingsSection = {
    name: "prompt",
    order: 25,
    description: () => `${promptFiles().join(", ") || "no files yet"} — prompts for the keys, in ${shownFolder(PROMPTS_DIR)}; opens in ${editor()}`,
    menu: (words) => words.length > 0 ? [] : [
      ...promptFiles().map((name) => ({ value: name, description: `open it in ${editor()}` })),
      { value: "new", description: "a new file: type its name", edit: true },
    ],
    handler: (args) => {
      const typed = args.trim();
      const name = typed.replace(/^new(\s+|$)/, "");
      if (!name) {
        if (typed === "new") {
          bus.emit("ui:error", { message: "/prompt new: type the file's name after it" });
          return;
        }
        bus.emit("ui:info", {
          message: `Prompt files in ${shownFolder(PROMPTS_DIR)}: ${promptFiles().join(", ") || "none yet"} — /prompt <file> opens one, /prompt new <name> makes one`,
        });
        return;
      }
      // As for a key's prompt: a bare name is a file in ~/.agent-sh/prompts,
      // a path is any file.
      if (name.includes("/") || name.startsWith("~")) {
        editFile(deps, path.resolve(expandHome(name)));
        return;
      }
      if (!isPromptFileName(name)) {
        bus.emit("ui:error", { message: `/prompt: "${name}" cannot be picked for a key: no spaces, no leading dot, and not default, text, edit or new` });
        return;
      }
      editFile(deps, path.join(PROMPTS_DIR, name));
    },
  };

  for (const section of [prompt, systemPrompt]) bus.emit("settings:register-section", section);
  bus.emit("command:register", {
    name: "/system-prompt",
    description: `Edit ${shownFolder(GLOBAL_AGENTS_MD)}, what ash is told in every conversation`,
    handler: systemPrompt.handler,
  });
  bus.emit("command:register", {
    name: "/prompt",
    description: `Edit a prompt file for a key (${shownFolder(PROMPTS_DIR)})`,
    menu: prompt.menu,
    handler: prompt.handler,
  });
}
