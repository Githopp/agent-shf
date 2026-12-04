/**
 * Named colour themes for the palette (see palette.ts), chosen with the
 * `theme` setting or `/theme`.
 *
 * A theme is written in pi's theme format (`vars` naming colours, `colors`
 * mapping pi's roles to a var, a `#rrggbb` hex, a 256-colour index, or ""
 * for the terminal's own foreground), so a pi theme carries over unchanged.
 * Only the roles agent-sh has a palette slot for are used; the rest of the
 * palette keeps its defaults.
 */
import { resetPalette, setPalette, type ColorPalette } from "./palette.js";

export interface PiTheme {
  name?: string;
  vars?: Record<string, string | number>;
  colors: Record<string, string | number>;
}

/** The palette slots a pi theme fills: agent-sh's slot ← pi's role. */
const PI_ROLES: ReadonlyArray<[keyof ColorPalette, string]> = [
  ["accent", "accent"],
  ["success", "success"],
  ["warning", "warning"],
  ["error", "error"],
  ["muted", "muted"],
  ["mdHeading", "mdHeading"],
  ["mdLink", "mdLink"],
  ["mdLinkUrl", "mdLinkUrl"],
  ["mdCode", "mdCode"],
  ["mdCodeBlock", "mdCodeBlock"],
  ["mdCodeBlockBorder", "mdCodeBlockBorder"],
  ["mdQuote", "mdQuote"],
  ["mdQuoteBorder", "mdQuoteBorder"],
  ["mdHr", "mdHr"],
  ["mdListBullet", "mdListBullet"],
];

/** The SGR foreground for a pi colour value, following var names. */
function piForeground(theme: PiTheme, value: string | number, seen = new Set<string>()): string | undefined {
  if (typeof value === "number") return `\x1b[38;5;${value}m`;
  if (value === "") return "\x1b[39m";
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
  }
  const next = theme.vars?.[value];
  if (next === undefined || seen.has(value)) return undefined;
  seen.add(value);
  return piForeground(theme, next, seen);
}

/** The palette overrides a pi theme makes. */
export function paletteFromPiTheme(theme: PiTheme): Partial<ColorPalette> {
  const out: Partial<ColorPalette> = {};
  for (const [slot, role] of PI_ROLES) {
    const value = theme.colors[role];
    if (value === undefined) continue;
    const sgr = piForeground(theme, value);
    if (sgr) out[slot] = sgr;
  }
  return out;
}

/** vibe: dark pinks, purples and blues (pi theme "vibe-nix"). */
const VIBE: PiTheme = {
  name: "vibe-nix",
  vars: {
    accent: "#8abeb7", blue: "#5f87ff", customMsgBg: "#2d2838", cyan: "#00d7ff",
    darkGray: "#505050", dimGray: "#666666", gray: "#808080", green: "#b5bd68",
    red: "#cc6666", selectedBg: "#3a3a4a", text: "#d4d4d4", toolErrorBg: "#3c2828",
    toolPendingBg: "#282832", toolSuccessBg: "#283228", userMsgBg: "#343541",
    vibeBlue: "#4d6fb7", vibeDeep: "#780046", vibePink: "#a0006e",
    vibePurple: "#6e28aa", vibeSky: "#77b6e1", yellow: "#ffff00",
  },
  colors: {
    accent: "accent", bashMode: "#e1b677", border: "blue", borderAccent: "cyan",
    borderMuted: "vibeDeep", customMessageBg: "customMsgBg", customMessageLabel: "#9575cd",
    customMessageText: "text", dim: "dimGray", error: "red",
    mdCode: "vibePink", mdCodeBlock: "", mdCodeBlockBorder: "gray", mdHeading: "#f0c674",
    mdHr: "gray", mdLink: "#81a2be", mdLinkUrl: "dimGray", mdListBullet: "accent",
    mdQuote: "gray", mdQuoteBorder: "gray", muted: "gray", selectedBg: "selectedBg",
    success: "green", syntaxComment: "gray", syntaxFunction: "vibeSky",
    syntaxKeyword: "vibePink", syntaxNumber: "vibePurple", syntaxOperator: "vibeSky",
    syntaxPunctuation: "gray", syntaxString: "#77e1b6", syntaxType: "vibeBlue",
    syntaxVariable: "#e1b677", text: "text", thinkingHigh: "vibeBlue",
    thinkingLow: "vibePink", thinkingMedium: "vibePurple", thinkingMinimal: "vibeDeep",
    thinkingOff: "dimGray", thinkingText: "gray", thinkingXhigh: "vibeSky",
    toolDiffAdded: "green", toolDiffContext: "gray", toolDiffRemoved: "red",
    toolErrorBg: "toolErrorBg", toolOutput: "gray", toolPendingBg: "toolPendingBg",
    toolSuccessBg: "toolSuccessBg", toolTitle: "text", userMessageBg: "userMsgBg",
    userMessageText: "text", warning: "yellow",
  },
};

/** The themes by name; `default` is the palette as it ships. */
const THEMES: Readonly<Record<string, Partial<ColorPalette>>> = {
  default: {},
  vibe: paletteFromPiTheme(VIBE),
};

export const DEFAULT_THEME = "default";

export function themeNames(): string[] {
  return Object.keys(THEMES);
}

let current = DEFAULT_THEME;

/** The theme applied last (`default` until one is). */
export function currentTheme(): string {
  return current;
}

/** Apply the theme `name` over the default palette; false for an unknown name. */
export function applyTheme(name: string): boolean {
  const overrides = THEMES[name];
  if (!overrides) return false;
  resetPalette();
  setPalette(overrides);
  current = name;
  return true;
}

/** The theme after `name` in themeNames(), wrapping around: /theme's toggle. */
export function nextTheme(name: string = current): string {
  const names = themeNames();
  return names[(names.indexOf(name) + 1) % names.length]!;
}

