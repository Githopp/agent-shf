/**
 * How an agent mode's key looks in the prompt. Each key has its own colour,
 * so the modes are told apart at a glance (the icon alone is easy to miss
 * between the indicator and the text), and an alias shows the key it was
 * opened with: the sign you typed is the sign you see.
 */
import { palette as p } from "../utils/palette.js";
import type { InputModeConfig } from "./host-types.js";

/**
 * The colour of each safe trigger (see SAFE_TRIGGERS in agent-modes.ts).
 * Basic ANSI colours follow the terminal's own palette, so they suit every
 * theme; `>` takes the palette's `accent` (cyan by default), the colour of
 * everything the agent draws, read on every draw so a theme (`/theme`,
 * setPalette()) applies to it too. No other key is cyan, so `>` stands out.
 */
const TRIGGER_COLOURS: Readonly<Record<string, string>> = {
  "#": "\x1b[35m", // magenta
  "-": "\x1b[32m", // green
  "+": "\x1b[34m", // blue
  ",": "\x1b[31m", // red
  "<": "\x1b[91m", // bright red
  "'": "\x1b[93m", // bright yellow
  "\"": "\x1b[95m", // bright magenta
  "?": "\x1b[33m", // yellow
  "=": "\x1b[92m", // bright green
  "@": "\x1b[94m", // bright blue
};

/** The SGR colour of `key`, a trigger or an alias of one. */
export function triggerColour(key: string): string {
  return key === ">" ? p.accent : TRIGGER_COLOURS[key] ?? p.accent;
}

/**
 * The icon the prompt shows for a mode opened with `key`: the mode's own
 * icon (its `promptIcon`, by default the trigger) when opened by its
 * trigger, the key itself when opened by an alias.
 */
export function modePromptIcon(mode: Pick<InputModeConfig, "trigger" | "promptIcon">, key: string): string {
  return key === mode.trigger ? mode.promptIcon : key;
}

/** The icon as the prompt draws it: in its key's colour, bold. */
export function styledIcon(icon: string, key: string): string {
  return `${triggerColour(key)}${p.bold}${icon}${p.reset}`;
}
