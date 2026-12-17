/**
 * Colour themes: applies the `theme` setting at startup and adds `/theme`
 * and the `theme` section of `/settings`.
 *
 * `/theme` alone switches to the next theme (with two, a toggle);
 * `/theme <name>` and `/settings theme <name>` pick one. The choice is saved
 * to settings.json, like `/backend` and `/model`. A theme extension loaded
 * later (setPalette) still wins at startup; `/theme` replaces it until the
 * next start.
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

  /** Put theme `name` in force and save it; say what happened. */
  const pick = (name: string): void => {
    if (!applyTheme(name)) {
      bus.emit("ui:error", { message: `Unknown theme: ${name}. Themes: ${themeNames().join(", ")}` });
      return;
    }
    const saved = updateSettings({ theme: name });
    bus.emit("ui:info", { message: `Theme: ${name} (${saved ? "saved as default" : "this session only; settings not saved"})` });
  };

  ctx.registerCommand("/theme", `Switch the colour theme (${themeNames().join(", ")}); alone: the next one`, (args) => {
    pick(args.trim() || nextTheme());
  });

  bus.emit("settings:register-section", {
    name: "theme",
    order: 30,
    description: () => `${currentTheme()} — the colours (${themeNames().join(", ")})`,
    menu: (words) => (words.length > 0 ? [] : themeNames().map((name) => ({ value: name, active: name === currentTheme() }))),
    // Alone it says the theme: in /settings a bare section never toggles.
    handler: (args) => {
      const name = args.trim();
      if (!name) {
        bus.emit("ui:info", { message: `Theme: ${currentTheme()}. Themes: ${themeNames().join(", ")}` });
        return;
      }
      pick(name);
    },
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
