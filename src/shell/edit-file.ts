/**
 * Opening agent-sh's own text files in an editor, at the shell prompt: the
 * agent's standing instructions (/system-prompt) and the prompt files of the
 * keys (/prompt, /settings keys <key> prompt edit).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { EventBus } from "../core/event-bus.js";
import { CONFIG_DIR, type Settings } from "../core/settings.js";

/** Where the keys' prompt files are (~/.agent-sh/prompts). */
export const PROMPTS_DIR = path.join(CONFIG_DIR, "prompts");

/** Words of the prompt menus, so no file of that name can be picked in them. */
const RESERVED = ["default", "text", "edit", "new"];

/** Whether a menu can offer a prompt file of this name: not hidden, no
 *  space, and not a word of the menu. */
export const isPromptFileName = (name: string): boolean =>
  !name.startsWith(".") && !/\s/.test(name) && !RESERVED.includes(name);

/** The files in PROMPTS_DIR a menu can offer. */
export function promptFiles(): string[] {
  try {
    return fs.readdirSync(PROMPTS_DIR, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && isPromptFileName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? "").split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The editor, as a shell command: the `editor` setting, else vim. Without vim
 * the usual convention: $VISUAL, then $EDITOR, then vi or nano. vim comes
 * before the variables since NixOS sets EDITOR=nano for everyone.
 */
export function editorCommand(setting?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (setting?.trim()) return setting.trim();
  if (onPath("vim", env)) return "vim";
  return env.VISUAL?.trim() || env.EDITOR?.trim()
    || ["vi", "nano"].find((name) => onPath(name, env)) || "vim";
}

/** The editor in a menu's row: "vim", "code". */
export const editorName = (setting?: string): string =>
  path.basename(editorCommand(setting).split(/\s+/)[0]!);

/** `file` as one word for bash, zsh and fish. */
const quoted = (file: string): string =>
  /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, "'\\''")}'`;

export interface EditFileDeps {
  bus: EventBus;
  /** Handler registry: input:run-editor. */
  call: (name: string, ...args: unknown[]) => unknown;
  settings: { get(): Settings };
}

/** Open `file` in the editor, at the shell prompt; the agent prompt comes
 *  back when it closes. The file need not exist: saving makes it. */
export function editFile(deps: EditFileDeps, file: string): void {
  const command = `${editorCommand(deps.settings.get().editor)} ${quoted(file)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (err) {
    deps.bus.emit("ui:error", { message: `cannot open ${file}: ${err instanceof Error ? err.message : String(err)}` });
    return;
  }
  if (deps.call("input:run-editor", command) !== true) {
    deps.bus.emit("ui:error", { message: `no agent prompt to open an editor from; run: ${command}` });
  }
}
