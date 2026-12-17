import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "agent-sh-theme-"));
process.env.AGENT_SH_HOME = HOME;

const { createCore } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
const { default: activateTheme } = await import("../../src/extensions/theme.js");
const { palette, resetPalette } = await import("../../src/utils/palette.js");
const { applyTheme, paletteFromPiTheme, themeNames } = await import("../../src/utils/themes.js");
const { reloadSettings } = await import("../../src/core/settings.js");
type AppConfig = import("../../src/shell/host-types.js").AppConfig;

const CYAN = "\x1b[36m";
const VIBE_ACCENT = "\x1b[38;2;138;190;183m"; // #8abeb7

function setup() {
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  activateTheme(ctx);
  const infos: string[] = [];
  const errors: string[] = [];
  core.bus.on("ui:info", (e) => { infos.push(e.message); });
  core.bus.on("ui:error", (e) => { errors.push(e.message); });
  const run = (args: string) => core.bus.emit("command:execute", { name: "/theme", args });
  return { bus: core.bus, infos, errors, run };
}

const saved = () => JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8")).theme;

test("a pi theme becomes palette colours: vars are followed, hex is truecolor, \"\" is the terminal's own", () => {
  const overrides = paletteFromPiTheme({
    vars: { pink: "#a0006e", alias: "pink" },
    colors: { accent: "alias", mdCodeBlock: "", warning: 226, mdLink: "nowhere", thinkingText: "#808080" },
  });
  assert.deepEqual(overrides, {
    accent: "\x1b[38;2;160;0;110m",
    mdCodeBlock: "\x1b[39m",
    warning: "\x1b[38;5;226m",
  }, "an unknown var is left out, a role agent-sh has no slot for is ignored");
});

test("vibe sets its own colours over the defaults; default brings the defaults back", () => {
  assert.deepEqual(themeNames(), ["default", "vibe"]);
  assert.ok(applyTheme("vibe"));
  assert.equal(palette.accent, VIBE_ACCENT);
  assert.equal(palette.mdCode, "\x1b[38;2;160;0;110m", "vibePink");
  assert.ok(applyTheme("default"));
  assert.equal(palette.accent, CYAN);
  assert.equal(applyTheme("nope"), false);
  assert.equal(palette.accent, CYAN, "an unknown theme changes nothing");
});

test("/theme alone toggles and saves; /theme <name> picks; an unknown name is refused", () => {
  resetPalette();
  const s = setup();
  s.run("");
  assert.equal(palette.accent, VIBE_ACCENT);
  assert.equal(saved(), "vibe");
  assert.deepEqual(s.infos, ["Theme: vibe (saved as default)"]);
  s.run("");
  assert.equal(palette.accent, CYAN, "and back");
  assert.equal(saved(), "default");
  s.run("vibe");
  s.run("vibe");
  assert.equal(saved(), "vibe", "naming the active theme keeps it");
  s.run("solarized");
  assert.match(s.errors[0] ?? "", /Unknown theme: solarized\. Themes: default, vibe/);
  assert.equal(palette.accent, VIBE_ACCENT);
  applyTheme("default");
});

test("the theme setting applies at startup", () => {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ theme: "vibe" }));
  reloadSettings();
  resetPalette();
  setup();
  assert.equal(palette.accent, VIBE_ACCENT);
  applyTheme("default");
});

test("theme names complete once typed; a bare /theme has no menu, so it toggles", () => {
  const s = setup();
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", { buffer: `/theme ${args}`, command: "/theme", commandArgs: args, items: [] }).items;
  assert.deepEqual(ask("v").map((i) => i.name), ["/theme vibe"]);
  assert.deepEqual(ask(""), []);
});

test("/settings theme lists the themes, the active one marked; a pick applies and saves it; alone it says the theme", () => {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ theme: "default" }));
  reloadSettings();
  resetPalette();
  const s = setup();
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", {
    buffer: `/settings ${args}`, command: "/settings", commandArgs: args, items: [],
  }).items;
  assert.equal(ask("").find((i) => i.name === "/settings theme")?.description, "default — the colours (default, vibe)");
  assert.deepEqual(ask("theme ").map((i) => [i.name, !!i.active]), [["/settings theme default", true], ["/settings theme vibe", false]]);
  s.bus.emit("command:execute", { name: "/settings", args: "theme vibe" });
  assert.equal(palette.accent, VIBE_ACCENT);
  assert.equal(saved(), "vibe");
  assert.deepEqual(ask("theme ").filter((i) => i.active).map((i) => i.name), ["/settings theme vibe"]);
  s.bus.emit("command:execute", { name: "/settings", args: "theme" });
  assert.equal(palette.accent, VIBE_ACCENT, "alone it does not toggle");
  assert.deepEqual(s.infos, ["Theme: vibe (saved as default)", "Theme: vibe. Themes: default, vibe"]);
  applyTheme("default");
});
