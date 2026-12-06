/**
 * `/output` and Ctrl-O: the output mode a turn is drawn in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "agent-sh-output-mode-"));
process.env.AGENT_SH_HOME = HOME;

const { createCore } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
const { default: activateOutputMode } = await import("../../src/extensions/output-mode.js");
const { reloadSettings } = await import("../../src/core/settings.js");
type AppConfig = import("../../src/shell/host-types.js").AppConfig;

/** A core with /output loaded, starting from `mode` on disk. */
function setup(mode: "quiet" | "normal" | "full" = "normal") {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ outputMode: mode }), "utf8");
  reloadSettings();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  activateOutputMode(ctx);
  const infos: string[] = [];
  const errors: string[] = [];
  const modes: string[] = [];
  core.bus.on("ui:info", (e) => { infos.push(e.message); });
  core.bus.on("ui:error", (e) => { errors.push(e.message); });
  core.bus.on("output:mode", (e) => { modes.push(e.mode); });
  const run = (args: string) => core.bus.emit("command:execute", { name: "/output", args });
  const key = (k: string) => core.bus.emit("input:keypress", { key: k });
  return { bus: core.bus, infos, errors, modes, run, key };
}

const saved = () => JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8")).outputMode;

test("/output quiet saves the mode and announces it", () => {
  const s = setup();
  s.run("quiet");
  assert.equal(saved(), "quiet");
  assert.deepEqual(s.modes, ["quiet"], "the renderer hears about it");
  assert.deepEqual(s.infos, ["Output: quiet (saved as default)"]);
  assert.deepEqual(s.errors, []);
});

test("/output alone says the current mode and the options", () => {
  const s = setup("full");
  s.run("");
  assert.deepEqual(s.infos, ["Output: full. Modes: quiet, normal, full"]);
  assert.deepEqual(s.modes, [], "saying it changes nothing");
});

test("Ctrl-O cycles normal → full → quiet → normal, saving each", () => {
  const s = setup("normal");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["full"]);
  assert.equal(saved(), "full");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["full", "quiet"]);
  s.key("\x0f");
  assert.deepEqual(s.modes, ["full", "quiet", "normal"]);
  assert.equal(saved(), "normal");
  assert.deepEqual(s.infos, [
    "Output: full (saved as default)",
    "Output: quiet (saved as default)",
    "Output: normal (saved as default)",
  ]);
  // Another key leaves the mode alone.
  s.key("\x14");
  assert.deepEqual(s.modes, ["full", "quiet", "normal"]);
});

test("an unknown mode is refused and nothing is saved", () => {
  const s = setup("normal");
  s.run("loud");
  assert.deepEqual(s.errors, ["Unknown output mode: loud. Modes: quiet, normal, full"]);
  assert.equal(saved(), "normal");
  assert.deepEqual(s.modes, []);
});

test("the modes complete once typed, the active one marked", () => {
  const s = setup("normal");
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", { buffer: `/output ${args}`, command: "/output", commandArgs: args, items: [] }).items as { name: string; active?: boolean }[];
  const all = ask("");
  assert.deepEqual(all.map((i) => i.name), ["/output quiet", "/output normal", "/output full"]);
  assert.deepEqual(all.filter((i) => i.active).map((i) => i.name), ["/output normal"]);
  assert.deepEqual(ask("q").map((i) => i.name), ["/output quiet"]);
  assert.deepEqual(ask("x"), []);
});
