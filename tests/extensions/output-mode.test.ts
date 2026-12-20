/**
 * `/output`, `/focus` and Ctrl-O: the output mode a turn is drawn in, and how
 * focus animates the question's frame.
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

type Mode = "clean" | "think" | "normal" | "full" | "focus";

/** A core with /output and /focus loaded, starting from `mode` on disk. */
function setup(mode: Mode = "normal", more: Record<string, unknown> = {}) {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ outputMode: mode, ...more }), "utf8");
  reloadSettings();
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  activateOutputMode(ctx);
  const infos: string[] = [];
  const errors: string[] = [];
  const modes: string[] = [];
  const animations: string[] = [];
  core.bus.on("ui:info", (e) => { infos.push(e.message); });
  core.bus.on("ui:error", (e) => { errors.push(e.message); });
  core.bus.on("output:mode", (e) => { modes.push(e.mode); });
  core.bus.on("output:focus-animation", (e) => { animations.push(e.animation); });
  const run = (args: string) => core.bus.emit("command:execute", { name: "/output", args });
  const runFocus = (args: string) => core.bus.emit("command:execute", { name: "/focus", args });
  const key = (k: string) => core.bus.emit("input:keypress", { key: k });
  return { bus: core.bus, infos, errors, modes, animations, run, runFocus, key };
}

const onDisk = () => JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8")) as Record<string, unknown>;
const saved = () => onDisk().outputMode;

test("/output clean saves the mode and announces it", () => {
  const s = setup();
  s.run("clean");
  assert.equal(saved(), "clean");
  assert.deepEqual(s.modes, ["clean"], "the renderer hears about it");
  assert.deepEqual(s.infos, ["Output: clean (saved as default)"]);
  assert.deepEqual(s.errors, []);
});

test("/output think saves the mode and announces it", () => {
  const s = setup();
  s.run("think");
  assert.equal(saved(), "think");
  assert.deepEqual(s.modes, ["think"], "the renderer hears about it");
  assert.deepEqual(s.infos, ["Output: think (saved as default)"]);
  assert.deepEqual(s.errors, []);
});

test("/output alone says the current mode and the options", () => {
  const s = setup("full");
  s.run("");
  assert.deepEqual(s.infos, ["Output: full. Modes: clean, think, normal, full, focus"]);
  assert.deepEqual(s.modes, [], "saying it changes nothing");
});

test("Ctrl-O cycles normal → think → clean → focus → full → normal, saving each", () => {
  const s = setup("normal");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["think"]);
  assert.equal(saved(), "think");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["think", "clean"]);
  assert.equal(saved(), "clean");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["think", "clean", "focus"]);
  assert.equal(saved(), "focus");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["think", "clean", "focus", "full"]);
  assert.equal(saved(), "full");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["think", "clean", "focus", "full", "normal"]);
  assert.equal(saved(), "normal");
  assert.deepEqual(s.infos, [
    "Output: think (saved as default)",
    "Output: clean (saved as default)",
    "Output: focus (saved as default)",
    "Output: full (saved as default)",
    "Output: normal (saved as default)",
  ]);
  // Another key leaves the mode alone.
  s.key("\x14");
  assert.deepEqual(s.modes, ["think", "clean", "focus", "full", "normal"]);
});

test("Ctrl-O goes on from the saved mode", () => {
  const s = setup("focus");
  s.key("\x0f");
  assert.deepEqual(s.modes, ["full"]);
  assert.equal(saved(), "full");
});

test("an unknown mode is refused and nothing is saved", () => {
  const s = setup("normal");
  s.run("loud");
  assert.deepEqual(s.errors, ["Unknown output mode: loud. Modes: clean, think, normal, full, focus"]);
  assert.equal(saved(), "normal");
  assert.deepEqual(s.modes, []);
});

test("the modes complete once typed, the active one marked", () => {
  const s = setup("normal");
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", { buffer: `/output ${args}`, command: "/output", commandArgs: args, items: [] }).items as { name: string; active?: boolean }[];
  const all = ask("");
  assert.deepEqual(all.map((i) => i.name), ["/output clean", "/output think", "/output normal", "/output full", "/output focus"]);
  assert.deepEqual(all.filter((i) => i.active).map((i) => i.name), ["/output normal"]);
  assert.deepEqual(ask("c").map((i) => i.name), ["/output clean"]);
  assert.deepEqual(ask("t").map((i) => i.name), ["/output think"]);
  assert.deepEqual(ask("x"), []);
});

test("/output focus saves the mode and announces it", () => {
  const s = setup("normal");
  s.run("focus");
  assert.equal(saved(), "focus");
  assert.deepEqual(s.modes, ["focus"], "the renderer hears about it");
  assert.deepEqual(s.infos, ["Output: focus (saved as default)"]);
  assert.deepEqual(s.errors, []);
});

test("/focus toggles focus and comes back to the mode it was on", () => {
  const s = setup("normal");
  s.runFocus("");
  assert.equal(saved(), "focus");
  assert.deepEqual(s.modes, ["focus"]);
  s.runFocus("");
  assert.equal(saved(), "normal");
  assert.deepEqual(s.modes, ["focus", "normal"]);
  assert.deepEqual(s.infos, ["Output: focus (saved as default)", "Output: normal (saved as default)"]);
  assert.deepEqual(s.errors, []);

  // From full, back to full.
  const f = setup("full");
  f.runFocus("");
  assert.equal(saved(), "focus");
  f.runFocus("");
  assert.equal(saved(), "full");
  assert.deepEqual(f.modes, ["focus", "full"]);
});

test("/focus from a settings file that says focus goes back to normal", () => {
  const s = setup("focus");
  s.runFocus("");
  assert.equal(saved(), "normal");
  assert.deepEqual(s.modes, ["normal"]);
  assert.deepEqual(s.infos, ["Output: normal (saved as default)"]);
});

test("focus remembers the mode it came from, whichever command turned it on", () => {
  const s = setup("normal");
  s.run("full");
  s.run("focus");
  s.runFocus("");
  assert.equal(saved(), "full");
  assert.deepEqual(s.modes, ["full", "focus", "full"]);

  // Ctrl-O into focus: back to the mode it left.
  const k = setup("clean");
  k.key("\x0f");
  assert.equal(saved(), "focus");
  k.runFocus("");
  assert.equal(saved(), "clean");
  assert.deepEqual(k.modes, ["focus", "clean"]);
});

test("/focus pulse saves the animation and turns focus on, one info line", () => {
  const s = setup("normal");
  s.runFocus("pulse");
  assert.equal(onDisk().focusAnimation, "pulse", "the animation is saved");
  assert.equal(onDisk().outputMode, "focus", "and so is the mode");
  assert.deepEqual(s.animations, ["pulse"]);
  assert.deepEqual(s.modes, ["focus"]);
  assert.deepEqual(s.infos, ["Focus: pulse (saved as default)"]);
  assert.deepEqual(s.errors, []);
});

test("an unknown focus animation is refused and nothing is saved or emitted", () => {
  const s = setup("normal");
  s.runFocus("wobble");
  assert.deepEqual(s.errors, ["Unknown focus animation: wobble. Animations: light, pulse, off"]);
  assert.equal(saved(), "normal");
  assert.equal(onDisk().focusAnimation, undefined);
  assert.deepEqual(s.modes, []);
  assert.deepEqual(s.animations, []);
  assert.deepEqual(s.infos, []);
});

test("the focus animations complete after a prefix, the active one marked", () => {
  const s = setup("normal");
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", { buffer: `/focus ${args}`, command: "/focus", commandArgs: args, items: [] }).items as { name: string; description?: string; active?: boolean }[];
  assert.deepEqual(ask(""), [], "/focus alone toggles, so it opens no menu");
  assert.deepEqual(ask("p").map((i) => i.name), ["/focus pulse"]);
  const off = ask("o");
  assert.deepEqual(off.map((i) => i.name), ["/focus off"]);
  assert.deepEqual(off.map((i) => [i.description, i.active]), [["", false]], "not the active animation yet");
  assert.deepEqual(ask("x"), []);
  s.runFocus("off");
  const picked = ask("o");
  assert.deepEqual(picked.map((i) => i.name), ["/focus off"]);
  assert.deepEqual(picked.map((i) => [i.description, i.active]), [["(active)", true]], "follows the pick");
  assert.deepEqual(ask(""), [], "still no menu once focus is on");
});

test("/settings output lists the modes with what each draws; a pick sets and saves it, as /output does", () => {
  const s = setup("normal");
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", {
    buffer: `/settings ${args}`, command: "/settings", commandArgs: args, items: [],
  }).items as { name: string; description?: string; active?: boolean }[];
  assert.equal(ask("").find((i) => i.name === "/settings output")?.description, "normal — how much of a turn is drawn (Ctrl-O cycles it)");
  const rows = ask("output ");
  assert.deepEqual(rows.map((i) => i.name), ["/settings output clean", "/settings output think", "/settings output normal", "/settings output full", "/settings output focus"]);
  assert.deepEqual(rows.filter((i) => i.active).map((i) => i.name), ["/settings output normal"]);
  assert.match(rows[0]!.description!, /^your question and the answer only/);
  assert.match(rows[1]!.description!, /^your question, the agent.s thinking and the answer/);
  s.bus.emit("command:execute", { name: "/settings", args: "output full" });
  assert.equal(saved(), "full");
  assert.deepEqual(s.modes, ["full"]);
  assert.deepEqual(s.infos, ["Output: full (saved as default)"]);
});

test("/settings focus sets and saves the animation only: the output mode stays", () => {
  const s = setup("normal");
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", {
    buffer: `/settings ${args}`, command: "/settings", commandArgs: args, items: [],
  }).items as { name: string; description?: string; active?: boolean }[];
  assert.equal(ask("").find((i) => i.name === "/settings focus")?.description, "light — how the frame moves in focus output");
  assert.deepEqual(ask("focus ").map((i) => [i.name.split(" ").pop(), !!i.active]), [["light", true], ["pulse", false], ["off", false]]);
  s.bus.emit("command:execute", { name: "/settings", args: "focus pulse" });
  assert.equal(onDisk().focusAnimation, "pulse");
  assert.equal(saved(), "normal", "focus is not turned on");
  assert.deepEqual(s.modes, []);
  assert.deepEqual(s.animations, ["pulse"]);
  assert.deepEqual(s.infos, ["Focus: pulse (saved as default)"]);
  s.bus.emit("command:execute", { name: "/settings", args: "focus wobble" });
  assert.deepEqual(s.errors, ["Unknown focus animation: wobble. Animations: light, pulse, off"]);
});
