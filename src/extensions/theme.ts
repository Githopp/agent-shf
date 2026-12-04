/**
 * Colour themes: applies the `theme` setting at startup and adds `/theme`.
 *
 * `/theme` alone switches to the next theme (with two, a toggle);
 * `/theme <name>` picks one. The choice is saved to settings.json, like
 * `/backend` and `/model`. A theme extension loaded later (setPalette)
 * still wins at startup; `/theme` replaces it until the next start.
 */
import type { ExtensionContext } from "../shell/host-types.js";
import { getSettings, updateSettings } from "../core/settings.js";
import { applyTheme, currentTheme, nextTheme, themeNames } from "../utils/themes.js";

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;

  const configured = getSettings().theme;
  if (configured && !applyTheme(configured)) {
    console.warn(`[agent-sh] theme: unknown theme ${JSON.stringify(configured)}; one of ${themeNames().join(", ")}`);
  }

  ctx.registerCommand("/theme", `Switch the colour theme (${themeNames().join(", ")}); alone: the next one`, (args) => {
    const name = args.trim() || nextTheme();
    if (!applyTheme(name)) {
      bus.emit("ui:error", { message: `Unknown theme: ${name}. Themes: ${themeNames().join(", ")}` });
      return;
    }
    const saved = updateSettings({ theme: name });
    bus.emit("ui:info", { message: `Theme: ${name} (${saved ? "saved as default" : "this session only; settings not saved"})` });
  });

  // Names complete once typed (/theme v → /theme vibe). A bare /theme has
  // none, so it runs (the toggle) instead of opening a menu.
  bus.onPipe("autocomplete:request", (payload) => {
    if (payload.command !== "/theme") return payload;
    const partial = (payload.commandArgs ?? "").trim().toLowerCase();
    if (!partial) return payload;
    const items = themeNames()
      .filter((name) => name.startsWith(partial))
      .map((name) => ({ name: `/theme ${name}`, description: name === currentTheme() ? "(active)" : "", active: name === currentTheme() }));
    return items.length > 0 ? { ...payload, items: [...payload.items, ...items] } : payload;
  });
}
