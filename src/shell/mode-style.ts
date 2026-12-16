/**
 * How an agent mode's key looks in the prompt. Each key has its own colour,
 * so the modes are told apart at a glance (the icon alone is easy to miss
 * between the indicator and the text), and an alias shows the key it was
 * opened with: the sign you typed is the sign you see. A mode may take
 * another colour (`color` in its settings), and then everything that belongs
 * to it — the sign, the box its question is drawn in, the spinner, its tool
 * lines and its menus — wears that one.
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

/** What those colours are called, for the menus and the mode card. `>` is
 *  the palette's accent, which a theme may change. */
const TRIGGER_COLOUR_NAMES: Readonly<Record<string, string>> = {
  "#": "magenta",
  "-": "green",
  "+": "blue",
  ",": "red",
  "<": "bright-red",
  "'": "bright-yellow",
  "\"": "bright-magenta",
  "?": "yellow",
  "=": "bright-green",
  "@": "bright-blue",
};

const ACCENT_NAME = "cyan (the theme's accent)";

/** The colours a mode's `color` setting takes, by name. A name, unlike a raw
 *  SGR, reads on every theme for the basic sixteen. */
export const COLOUR_NAMES: Readonly<Record<string, string>> = {
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  "bright-red": "\x1b[91m",
  "bright-green": "\x1b[92m",
  "bright-yellow": "\x1b[93m",
  "bright-blue": "\x1b[94m",
  "bright-magenta": "\x1b[95m",
  "bright-cyan": "\x1b[96m",
  orange: "\x1b[38;5;208m",
  pink: "\x1b[38;5;213m",
  purple: "\x1b[38;5;141m",
};

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `value` as an SGR colour: a name (any case, `grey` too) or a hex triplet;
 *  undefined when it is neither, so a typo leaves the key as it was. */
export function parseColour(value: string): string | undefined {
  const name = value.trim().toLowerCase();
  const named = COLOUR_NAMES[name === "grey" ? "gray" : name];
  if (named) return named;
  const hex = HEX.exec(name)?.[1];
  if (!hex) return undefined;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

/** The SGR colour of `key`, a trigger or an alias of one. */
export function triggerColour(key: string): string {
  return key === ">" ? p.accent : TRIGGER_COLOURS[key] ?? p.accent;
}

/** What the colour a key has without a setting of its own is called. */
export function defaultColourName(key: string): string {
  return key === ">" ? ACCENT_NAME : TRIGGER_COLOUR_NAMES[key] ?? ACCENT_NAME;
}

/**
 * The colour of the mode opened with `key`: the one its settings chose
 * (`color`, already an SGR) when it has one, else the key's own.
 */
export function modeColour(mode: { color?: string } | undefined, key: string): string {
  return mode?.color ?? triggerColour(key);
}

/**
 * The icon the prompt shows for a mode opened with `key`: the mode's own
 * icon (its `promptIcon`, by default the trigger) when opened by its
 * trigger, the key itself when opened by an alias.
 */
export function modePromptIcon(mode: Pick<InputModeConfig, "trigger" | "promptIcon">, key: string): string {
  return key === mode.trigger ? mode.promptIcon : key;
}

/** The icon as the prompt draws it: in its mode's colour (or its key's own), bold. */
export function styledIcon(icon: string, key: string, colour?: string): string {
  return `${colour ?? triggerColour(key)}${p.bold}${icon}${p.reset}`;
}
