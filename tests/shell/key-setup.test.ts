/** /settings keys sets up the agent-mode keys: menus, saved changes, live reload. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-key-setup-"));

const { createCore, createSettingsService } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
const { mountAgentModes } = await import("../../src/shell/agent-modes.js");
const { registerKeySetup } = await import("../../src/shell/key-setup.js");
const { COLOUR_NAMES } = await import("../../src/shell/mode-style.js");
type AppConfig = import("../../src/core/types.js").AppConfig;
type InputModeConfig = import("../../src/shell/host-types.js").InputModeConfig;

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const MODELS: Record<string, Array<{ id: string; provider: string }>> = {
  ash: [{ id: "deepseek", provider: "mistral" }, { id: "qwen", provider: "strata" }],
  "claude-code": [{ id: "opus", provider: "claude-code" }, { id: "sonnet", provider: "claude-code" }],
  pi: [{ id: "large", provider: "mistral" }],
};

async function setup(agentModes: Record<string, unknown> = {}) {
  const settings = createSettingsService({ agentModes, defaultBackend: "pi" });
  const core = createCore({ settingsService: settings } as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  const caps = {
    ash: { readOnly: true, terminalOnly: true, systemPrompt: true, jail: true },
    "claude-code": { readOnly: true, terminalOnly: true, systemPrompt: true },
    pi: { systemPrompt: true },
  };
  for (const [name, capabilities] of Object.entries(caps)) {
    core.bus.emit("agent:register-backend", { name, capabilities, kill: () => {}, models: () => MODELS[name]! });
  }
  await core.activateBackend();
  /** The modes registered now, by key. */
  const live = new Map<string, InputModeConfig>();
  core.bus.on("input-mode:register", (mode) => live.set(mode.trigger, mode));
  core.bus.on("input-mode:unregister", ({ id }) => {
    for (const [key, mode] of live) if (mode.id === id) live.delete(key);
  });
  const infos: string[] = [];
  const errors: string[] = [];
  core.bus.on("ui:info", ({ message }) => infos.push(message));
  core.bus.on("ui:error", ({ message }) => errors.push(message));
  const modes = mountAgentModes(core.bus, () => settings.get(), { call: ctx.call });
  /** How often /settings keys registered the modes again (the picker must not). */
  const reloads: number[] = [];
  registerKeySetup({
    bus: core.bus, call: ctx.call, define: ctx.define, settings,
    modes: { ...modes, reload: () => { reloads.push(1); modes.reload(); } },
  });
  const menu = (args: string) => core.bus.emitPipe("autocomplete:request", {
    buffer: `/settings keys ${args}`, command: "/settings", commandArgs: `keys ${args}`, items: [],
  }).items.map((item) => ({ ...item, name: item.name.slice("/settings keys ".length) }));
  const run = (args: string) => core.bus.emit("command:execute", { name: "/settings", args: `keys ${args}` });
  /** The `/`-commands of the keys, as typing `/` lists them. */
  const commands = () => core.bus.emitPipe("autocomplete:request", {
    buffer: "/", command: null, commandArgs: null, items: [],
  }).items.filter((item) => item.name.length === 2).map((item) => ({ ...item }));
  /** The rows `/<key> ` offers: its own menu. */
  const keyMenu = (key: string, args = "") => core.bus.emitPipe("autocomplete:request", {
    buffer: `/${key} ${args}`, command: `/${key}`, commandArgs: args, items: [],
  }).items.map((item) => ({ ...item, name: item.name.slice(key.length + 2) }));
  const runKey = (key: string, args = "") => core.bus.emit("command:execute", { name: `/${key}`, args });
  const keys = () => settings.get().agentModes as Record<string, unknown>;
  return { core, settings, live, infos, errors, menu, run, keys, reloads, commands, keyMenu, runKey };
}

test("/settings keys lists the keys that exist, own ones then aliases, then new for the free ones", async () => {
  const s = await setup({ "#": ">", "-": { label: "claude", backend: "claude-code" } });
  const items = s.menu("");
  assert.deepEqual(items.map((i) => i.name), [">", "-", "?", "#", "new"]);
  const about = Object.fromEntries(items.map((i) => [i.name, i.description]));
  assert.equal(about[">"], "agent · pi (your backend) · read-write · also #");
  assert.equal(about["-"], "claude · claude-code · read-write");
  assert.equal(about["?"], "explain · pi (your backend) → ash · terminal only");
  assert.equal(about["#"], "opens > (agent)");
  assert.equal(about.new, "set up a free key: < + , ' \" = @");
  assert.ok(items.every((i) => i.menu), "each opens its next menu");

  // new: the free keys, each in its colour; a pick opens its fields.
  const free = s.menu("new ");
  assert.deepEqual(free.map((i) => i.name), ["new <", "new +", "new ,", "new '", "new \"", "new =", "new @"]);
  assert.equal(strip(free.at(-1)!.description!), "■ bright-blue — pick what to set first");
  assert.deepEqual(s.menu("new @ ").map((i) => i.name.slice(4)), s.menu("@ ").map((i) => i.name));
  assert.deepEqual(s.menu("new @ access ").map((i) => i.name.slice(4)), s.menu("@ access ").map((i) => i.name));

  // The keys row of /settings: the keys that exist, and how many are free.
  const top = s.core.bus.emitPipe("autocomplete:request", {
    buffer: "/settings ", command: "/settings", commandArgs: "", items: [],
  }).items;
  assert.deepEqual(top.map((i) => i.name).slice(0, 2), ["/settings keys", "/settings backend"]);
  assert.equal(top[0]!.description, "> agent · - claude · ? explain · # opens > — 7 free");
});

test("new <key> sets up a free key as <key> does; with every key set up there is no new", async () => {
  const s = await setup();
  s.run("new @ access r");
  assert.deepEqual(s.keys()["@"], { readOnly: true });
  assert.equal(s.infos.at(-1), "@ (new key): access read-only (saved)");
  assert.ok(s.menu("").some((i) => i.name === "@"), "@ is listed with the keys now");
  assert.ok(!s.menu("new ").some((i) => i.name === "new @"), "and no longer free");
  s.run("new");
  assert.equal(s.infos.at(-1), "Free: < # - + , ' \" = — /settings keys new <key> <field> <value> sets one up");

  const full = await setup(Object.fromEntries(["<", "+", ",", "'", "\"", "=", "@", "#", "-"].map((key) => [key, ">"])));
  assert.ok(!full.menu("").some((i) => i.name === "new"));
  full.run("new");
  assert.equal(full.infos.at(-1), "No key is free: every key is set up");
});

test("a key's menu lists its fields; a field's menu its values, with what each backend can enforce", async () => {
  const s = await setup();
  assert.deepEqual(s.menu("? ").map((i) => [i.name, !!i.edit]), [
    ["? backend", false], ["? model", false], ["? access", false], ["? history", false],
    ["? color", false], ["? prompt", false], ["? label", true], ["? remove", false],
  ]);
  assert.deepEqual(s.menu("> ").map((i) => i.name).includes("> remove"), false, "> stays");
  const access = s.menu("? access ");
  assert.deepEqual(access.map((i) => [i.name, !!i.active]), [["? access rw", false], ["? access r", false], ["? access j", false], ["? access t", true]]);
  assert.match(access[1]!.description, /^read-only.* — pi cannot enforce read-only: answers on ash/);
  const backends = s.menu("? backend ");
  assert.deepEqual(backends.map((i) => i.name), ["? backend default", "? backend ash", "? backend claude-code", "? backend pi"]);
  assert.equal(backends[0]!.description, "your backend, pi: follows /settings backend; cannot enforce terminal-only: answers on ash (active)");
  assert.equal(backends[2]!.description, "");
  assert.equal(s.menu("? backend c").length, 1, "typing filters the level");
});

test("setting a field saves it and registers the keys again at once", async () => {
  const s = await setup();
  s.run("? backend claude-code");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, backend: "claude-code" });
  assert.equal(s.infos.at(-1), "? explain: backend claude-code (saved)");
  assert.equal(strip(s.live.get("?")!.promptInfo!()!), "claude-code");

  s.run("? access r");
  assert.deepEqual(s.keys()["?"], { label: "explain", readOnly: true, backend: "claude-code" });
  assert.equal(s.live.get("?")!.indicator, "○");
  s.run("? history off");
  s.run("? label why");
  assert.deepEqual(s.keys()["?"], { label: "why", readOnly: true, backend: "claude-code", history: false });
  assert.equal(s.live.get("?")!.label, "why");
  s.run("? history on");
  assert.deepEqual(s.keys()["?"], { label: "why", readOnly: true, backend: "claude-code" });
  s.run("? backend default");
  assert.deepEqual(s.keys()["?"], { label: "why", readOnly: true });
  assert.deepEqual(s.errors, []);
});

test("model: the answering backend's models; a pick pins backend and model, default unpins the model", async () => {
  const s = await setup({ "-": { backend: "claude-code" } });
  assert.deepEqual(s.menu("- model ").map((i) => i.name), ["- model default", "- model opus", "- model sonnet"]);
  s.run("- model opus");
  assert.deepEqual(s.keys()["-"], { backend: "claude-code", model: "opus" });
  assert.equal(strip(s.live.get("-")!.promptInfo!()!), "claude-code (opus)");
  s.run("- model default");
  assert.deepEqual(s.keys()["-"], { backend: "claude-code" });

  // ? asks pi, which cannot hold terminal-only: ash answers, so ash's models.
  assert.deepEqual(s.menu("? model ").map((i) => i.name), ["? model default", "? model deepseek@mistral", "? model qwen@strata"]);
  s.run("? model qwen@strata");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, backend: "ash", model: "qwen", provider: "strata" });
});

test("a free key becomes a key; remove takes it away; a built-in key turns off; > stays", async () => {
  const s = await setup();
  s.run("@ access r");
  assert.deepEqual(s.keys()["@"], { readOnly: true });
  assert.equal(s.infos.at(-1), "@ (new key): access read-only (saved)");
  assert.ok(s.live.has("@"));
  s.run("@ remove");
  assert.equal("@" in s.keys(), false);
  assert.equal(s.live.has("@"), false);

  s.run("? remove");
  assert.equal(s.keys()["?"], false);
  assert.equal(s.live.has("?"), false);
  assert.ok(s.menu("new ").some((i) => i.name === "new ?"), "? is free now");
  s.run("? access t");
  assert.deepEqual(s.keys()["?"], { terminalOnly: true });

  s.run("> remove");
  assert.match(s.errors.at(-1)!, /> stays/);
  assert.ok(s.live.has(">"));
});

test("an alias set up becomes a key of its own, a copy of the mode it opened; removing a key removes its aliases", async () => {
  const s = await setup({ "#": "-", "=": "-", "-": { label: "claude", backend: "claude-code", indicator: "◆" } });
  assert.match(s.menu("# ").find((i) => i.name === "# remove")!.description, /# stops opening -/);
  s.run("# access r");
  assert.deepEqual(s.keys()["#"], { backend: "claude-code", readOnly: true });
  assert.deepEqual(s.live.get("-")!.aliases, ["="]);
  s.run("- remove");
  assert.equal("-" in s.keys(), false);
  assert.equal("=" in s.keys(), false);
  assert.match(s.infos.at(-1)!, /- removed, and its aliases =/);
});

test("/backend only switches your backend, as /settings backend does; bare /settings keys sums the keys up", async () => {
  const s = await setup();
  const backendMenu = () => s.core.bus.emitPipe("autocomplete:request", {
    buffer: "/backend ", command: "/backend", commandArgs: "", items: [],
  }).items;
  const settingsRow = () => s.core.bus.emitPipe("autocomplete:request", {
    buffer: "/settings ", command: "/settings", commandArgs: "", items: [],
  }).items.find((i) => i.name === "/settings backend")!.description;
  assert.deepEqual(backendMenu().map((i) => i.name), ["/backend ash", "/backend claude-code", "/backend pi"]);
  assert.ok(backendMenu().every((i) => !i.menu), "one level: no keys behind it");

  s.core.bus.emit("command:execute", { name: "/backend", args: "claude-code" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.settings.get().defaultBackend, "claude-code");
  assert.equal(settingsRow(), "claude-code — your backend; a key without a backend of its own asks it (installed: ash, claude-code, pi)");
  assert.match(s.menu("")[0]!.description!, /^agent · claude-code \(your backend\)/);

  s.core.bus.emit("command:execute", { name: "/settings", args: "backend ash" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.settings.get().defaultBackend, "ash");

  // A key's query on another backend (not persisted) leaves yours marked.
  s.core.bus.emit("config:switch-backend", { name: "pi", persist: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(backendMenu().filter((i) => i.active).map((i) => i.name), ["/backend ash"]);

  s.run("");
  const summary = strip(s.infos.at(-1)!);
  assert.match(summary, /^Your backend: ash — keys without a backend of their own ask it \(\/settings backend\)\nKeys:\n {2}> {2}agent · ash \(your backend\) · read-write\n {2}\? {2}explain · ash \(your backend\) · terminal only\nFree: < # - \+ , ' " = @ — \/settings keys new <key> sets one up$/);

  s.run("nope");
  assert.equal(s.errors.at(-1), "/settings keys: no key \"nope\" (keys: > < # - + , ' \" ? = @, or new)");
});

test("wrong values are refused with what is allowed, and nothing is saved", async () => {
  const s = await setup();
  s.run("? access x");
  s.run("? backend nope");
  s.run("? colour red");
  assert.deepEqual(s.errors, [
    "/settings keys ? access: one of rw, r, j, t",
    "No backend \"nope\" (available: ash, claude-code, pi)",
    "/settings keys ?: set one of backend, model, access, web, history, color, prompt, prompt-mode, label, remove",
  ]);
  assert.equal("?" in s.keys(), false);
});

test("prompt: the built-in one, a file from ~/.agent-sh/prompts or typed text; prompt-mode once the key has its own", async () => {
  const prompts = join(process.env.AGENT_SH_HOME!, "prompts");
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, "tone.txt"), "Be warm.\n");
  writeFileSync(join(prompts, "tutor.md"), "Teach.\n");
  writeFileSync(join(prompts, ".hidden"), "x");
  const s = await setup();
  const about = () => Object.fromEntries(s.menu("? ").map((i) => [i.name, i.description]));
  assert.equal(about()["? prompt"], "the terminal explainer (built in), added to the backend's own");
  assert.equal("? prompt-mode" in about(), false, "no prompt of its own: nothing to append or replace");
  assert.deepEqual(s.menu("? prompt ").map((i) => [i.name, !!i.active, !!i.edit]), [
    ["? prompt default", true, false], ["? prompt tone.txt", false, false], ["? prompt tutor.md", false, false],
    ["? prompt text", false, true],
  ]);

  s.run("? prompt tone.txt");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, systemPromptFile: join(prompts, "tone.txt") });
  assert.equal(s.infos.at(-1), `? explain: prompt ${join(prompts, "tone.txt")} (saved)`);
  assert.equal(s.menu("? prompt ").find((i) => i.active)?.name, "? prompt tone.txt");
  assert.ok(s.menu("? prompt ").some((i) => i.name === "? prompt edit"), "a prompt file can be edited");
  assert.match(s.menu("").find((i) => i.name === "?")!.description, / · prompt tone\.txt$/);
  assert.equal(about()["? prompt-mode"], "append — added to the backend's own instructions");
  assert.deepEqual(s.menu("? prompt-mode ").map((i) => [i.name, !!i.active]), [["? prompt-mode append", true], ["? prompt-mode replace", false]]);
  s.run("? prompt-mode replace");
  assert.equal((s.keys()["?"] as Record<string, unknown>).systemPromptMode, "replace");

  s.run("? prompt text Explain   it like I am new here.");
  assert.deepEqual(s.keys()["?"], {
    label: "explain", terminalOnly: true, systemPrompt: "Explain it like I am new here.", systemPromptMode: "replace",
  });
  assert.equal(s.menu("? prompt ").find((i) => i.active)?.name, "? prompt text");
  assert.equal(about()["? prompt"], "\"Explain it like I am new here.\"");

  s.run("? prompt default");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true }, "the built-in one again, and no mode left over");
  assert.deepEqual(s.errors, []);

  s.run("? prompt nope.md");
  s.run("? prompt edit");
  s.run("? prompt text");
  s.run("? prompt-mode replace");
  assert.deepEqual(s.errors, [
    `/settings keys ? prompt: no file ${join(prompts, "nope.md")}`,
    "/settings keys ? prompt edit: only for a key with a prompt file (set one first; /prompt new <name> makes one)",
    "/settings keys ? prompt text: type the instructions after it",
    "/settings keys ? prompt-mode: only for a key with a prompt of its own (set prompt first)",
  ]);
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true });
});

test("typing /settings keys @ completes the key, not files: a command with a menu owns its words", async () => {
  const { default: activateFileAutocomplete } = await import("../../src/extensions/file-autocomplete.js");
  const s = await setup({ "@": { label: "fix" } });
  activateFileAutocomplete(s.core.extensionContext({ quit: () => {} }));
  assert.deepEqual(s.menu("@").map((i) => i.name), ["@"]);
  // A free key completes after new; nothing else claims the word.
  assert.deepEqual(s.menu("new =").map((i) => i.name), ["new ="]);
  assert.deepEqual(s.menu("=").map((i) => i.name), [], "a free key is not listed with the keys, and no file either");
  // Elsewhere @ still completes files (the tests run in the repo).
  const elsewhere = s.core.bus.emitPipe("autocomplete:request", { buffer: "look at @pack", command: null, commandArgs: null, items: [] });
  assert.ok(elsewhere.items.some((i) => i.name.startsWith("package")));
});

test("a jailed key has a web field: on, off, or the jail settings' default; it stays when access stays j", async () => {
  const s = await setup({ "@": { label: "fix", backend: "ash", jail: true } });
  assert.deepEqual(s.menu("@ ").map((i) => i.name).slice(0, 4), ["@ backend", "@ model", "@ access", "@ web"]);
  assert.match(s.menu("@ ").find((i) => i.name === "@ web")!.description!, /^on \(default\)/);
  assert.deepEqual(s.menu("@ web ").map((i) => [i.name, i.active]), [["@ web on", false], ["@ web off", false], ["@ web default", true]]);
  assert.ok(!s.menu("> ").some((i) => i.name === "> web"), "only a jailed key has one");

  s.run("@ web off");
  assert.deepEqual(s.keys()["@"], { label: "fix", backend: "ash", jail: { web: false } });
  assert.match(strip(s.infos.at(-1)!), /@ fix: web off \(saved\)/);
  assert.match(s.menu("").find((i) => i.name === "@")!.description!, /jailed · web off/);
  s.run("@ access j");
  assert.deepEqual((s.keys()["@"] as { jail: unknown }).jail, { web: false }, "access j again keeps the jail's options");
  s.run("@ web default");
  assert.equal((s.keys()["@"] as { jail: unknown }).jail, true);

  s.run("> web off");
  assert.match(s.errors.at(-1)!, /only for a jailed key/);
  s.run("@ web maybe");
  assert.match(s.errors.at(-1)!, /on, off or default/);
});

// ── the ← picker's changes, saved to settings.json ──────────────────

test("the picker's access change is saved as /settings keys saves it, without reloading the modes", async () => {
  const s = await setup();
  s.core.bus.emit("agent-modes:save", { key: "?", access: "rw" });
  assert.deepEqual(s.keys()["?"], { label: "explain" }, "read-write: no terminalOnly left");
  assert.deepEqual(s.reloads, [], "the live mode has it already: a reload would close it");
  assert.deepEqual(s.errors, [], "nothing said on success");
});

test("a saved key drops the deprecated followUp", async () => {
  const s = await setup({ ">": { followUp: "interactive", backend: "pi" } });
  s.core.bus.emit("agent-modes:save", { key: ">", history: false });
  assert.deepEqual(s.keys()[">"], { backend: "pi", history: false });
});

test("a thinking level picked in the prompt is saved to the key and kept by later saves", async () => {
  const s = await setup();
  s.core.bus.emit("agent-modes:save", { key: ">", thinking: "high" });
  assert.deepEqual(s.keys()[">"], { thinking: "high" });
  assert.deepEqual(s.reloads, [], "the live mode has it already: a reload would close it");
  s.core.bus.emit("agent-modes:save", { key: ">", history: false });
  assert.deepEqual(s.keys()[">"], { thinking: "high", history: false });
  assert.deepEqual(s.errors, []);
});

test("an agent picked in the prompt is saved to the key, and \"\" removes it", async () => {
  const s = await setup({ ">": { backend: "claude-code", agent: "orchestrator" } });
  s.core.bus.emit("agent-modes:save", { key: ">", agent: "reviewer" });
  assert.deepEqual(s.keys()[">"], { backend: "claude-code", agent: "reviewer" });
  assert.deepEqual(s.reloads, [], "the live mode has it already: a reload would close it");
  s.core.bus.emit("agent-modes:save", { key: ">", agent: "" });
  assert.deepEqual(s.keys()[">"], { backend: "claude-code" }, "none removes the agent, keeps the rest");
  s.core.bus.emit("agent-modes:save", { key: ">", history: false });
  assert.deepEqual(s.keys()[">"], { backend: "claude-code", history: false }, "later saves keep it removed");
  assert.deepEqual(s.errors, []);
});

test("a model picked in the prompt is saved with its backend, provider, and no preset", async () => {
  const s = await setup({ ">": { preset: "claude opus" } });
  s.core.bus.emit("agent-modes:save", { key: ">", model: { backend: "pi", id: "large", provider: "mistral" } });
  assert.deepEqual(s.keys()[">"], { backend: "pi", model: "large", provider: "mistral" });
});

test("a preset picked in the prompt replaces the key's backend and model", async () => {
  const s = await setup({ ">": { backend: "pi", model: "large", provider: "mistral" } });
  s.core.bus.emit("agent-modes:save", { key: ">", preset: "claude opus" });
  assert.deepEqual(s.keys()[">"], { preset: "claude opus" });
});

test("the jail's web picked in the prompt lands in the key's jail, with the access level", async () => {
  const s = await setup({ "@": { label: "fix", backend: "ash" } });
  s.core.bus.emit("agent-modes:save", { key: "@", access: "j", web: false });
  assert.deepEqual(s.keys()["@"], { label: "fix", backend: "ash", jail: { web: false } });
  s.core.bus.emit("agent-modes:save", { key: "@", access: "rw" });
  assert.deepEqual(s.keys()["@"], { label: "fix", backend: "ash" }, "read-write drops the jail");
});

test("a settings.json that cannot be written is reported, and the live mode keeps its pick", async () => {
  const s = await setup();
  s.settings.update = () => false;
  s.core.bus.emit("agent-modes:save", { key: ">", access: "r" });
  assert.deepEqual(s.errors, [">: not saved: settings.json could not be written"]);
  assert.equal(">" in s.keys(), false);
});

test("color: the field's menu offers default, every name and hex", async () => {
  const s = await setup();
  const items = s.menu("? color ");
  assert.deepEqual(items.map((i) => i.name), [
    "? color default",
    ...Object.keys(COLOUR_NAMES).map((name) => `? color ${name}`),
    "? color hex",
  ]);
  const about = Object.fromEntries(items.map((i) => [i.name, i.description]));
  assert.equal(about["? color default"], "the key's own — yellow (active)");
  assert.equal(about["? color orange"], "\x1b[38;5;208m■\x1b[0m orange", "a swatch in the colour, then its name");
  assert.equal(about["? color hex"], "type #rrggbb");
  assert.equal(items.find((i) => i.name === "? color hex")!.edit, true);
  assert.deepEqual(items.filter((i) => i.active).map((i) => i.name), ["? color default"], "unset: default is active");

  // The key's own row names the colour of the key it was opened with.
  assert.match(s.menu("# color ").find((i) => i.name === "# color default")!.description, /^the key's own — magenta/);
  assert.match(s.menu("> color ").find((i) => i.name === "> color default")!.description,
    /^the key's own — cyan \(the theme's accent\)/);
});

test("color: a name or a hex is saved as typed, default takes it back, junk is refused", async () => {
  const s = await setup();
  s.run("? color orange");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "orange" });
  assert.equal(s.infos.at(-1), "? explain: color orange (saved)");
  assert.equal(s.live.get("?")!.color, "\x1b[38;5;208m", "the mode registered again draws in it");
  assert.deepEqual(s.menu("? color ").filter((i) => i.active).map((i) => i.name), ["? color orange"]);
  assert.match(s.menu("? ").find((i) => i.name === "? color")!.description, /\x1b\[38;5;208m■\x1b\[0m orange/);

  // A name in capitals is saved lower-case, so the menus and the settings agree.
  s.run("? color RED");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "red" });

  s.run("? color default");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true });
  assert.equal(s.live.get("?")!.color, undefined);

  s.run("? color #ff8800");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "#ff8800" });
  assert.equal(s.live.get("?")!.color, "\x1b[38;2;255;136;0m");
  s.run("? color #f80");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "#f80" });

  // The menu's own row: `hex #rrggbb`.
  s.run("? color hex #ff8800");
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "#ff8800" });

  const before = s.errors.length;
  s.run("? color nope");
  s.run("? color hex nope");
  s.run("? color #ff88");
  assert.deepEqual(s.errors.slice(before), [
    "/settings keys ? color: a name (red, orange, …), #rrggbb, or default",
    "/settings keys ? color: a name (red, orange, …), #rrggbb, or default",
    "/settings keys ? color: a name (red, orange, …), #rrggbb, or default",
  ]);
  assert.deepEqual(s.keys()["?"], { label: "explain", terminalOnly: true, color: "#ff8800" }, "nothing changed");
  assert.equal(s.reloads.length, 6, "only the good values registered the modes again");
});

test("a key with a colour says so in its line; the summary draws each sign in its key's colour", async () => {
  const s = await setup({ "?": { color: "orange" }, "-": { color: "purple" }, "#": "-" });
  s.run("-");
  assert.match(s.infos.at(-1)!, /agent - · pi \(your backend\) · read-write · colour purple/);
  s.run("");
  const summary = s.infos.at(-1)!;
  assert.ok(summary.includes("\x1b[38;5;141m-\x1b[0m"), "the key's own setting");
  assert.ok(summary.includes("\x1b[38;5;208m?\x1b[0m"));
  assert.ok(summary.includes("\x1b[36m>\x1b[0m"), "> keeps the theme's accent");
  assert.ok(summary.includes("\x1b[38;5;141m#\x1b[0m"), "an alias wears the colour of the mode it opens");
});

// ── /<key>: one command per key ────────────────────────────────────

test("every key that exists has a command of its own — the own keys and the aliases, never a free key", async () => {
  const s = await setup({ "#": ">", "-": { backend: "claude-code" } });
  const names = () => s.commands().map((item) => item.name).sort();
  assert.deepEqual(names(), ["/#", "/-", "/?", "/>"].sort());
  const about = Object.fromEntries(s.commands().map((item) => [item.name, item.description]));
  assert.equal(about["/>"], "agent: alone switches to it; print, or a field to set it up");
  assert.equal(about["/-"], "agent -: alone switches to it; print, or a field to set it up");
  assert.equal(about["/?"], "explain: alone switches to it; print, or a field to set it up");
  assert.equal(about["/#"], "opens > (agent): alone switches to it; print, or a field to set it up");
  assert.equal(about["/@"], undefined, "@ is free");
});

test("/settings keys @ backend ash gives @ its command; remove takes it away; a new label shows in it", async () => {
  const s = await setup();
  const names = () => s.commands().map((item) => item.name).sort();
  assert.deepEqual(names(), ["/?", "/>"].sort());
  const about = (name: string) => s.commands().find((item) => item.name === name)!.description;

  s.run("@ backend ash");
  assert.deepEqual(names(), ["/>", "/?", "/@"].sort());
  assert.equal(about("/@"), "agent @: alone switches to it; print, or a field to set it up");
  s.run("@ label fix");
  assert.equal(about("/@"), "fix: alone switches to it; print, or a field to set it up", "the label is the name it goes by");

  s.run("@ remove");
  assert.deepEqual(names(), ["/>", "/?"], "@ is free again");
  s.run("? remove");
  assert.deepEqual(names(), ["/>"], "a built-in key turned off goes too");
  assert.deepEqual(s.errors, []);
});

test("/<key> <field> <value> saves what /settings keys <key> <field> <value> saves; a backend name alone picks it", async () => {
  const byBackend = await setup();
  byBackend.run("? access r");

  const s = await setup();
  s.runKey("?", "access r");
  assert.deepEqual(s.keys(), byBackend.keys(), "the same settings.json entry");
  assert.equal(s.infos.at(-1), "? explain: access read-only (saved)");

  s.runKey("?", "claude-code");
  assert.deepEqual(s.keys()["?"], { label: "explain", readOnly: true, backend: "claude-code" });
  assert.equal(s.infos.at(-1), "? explain: backend claude-code (saved)");

  // Bare, it names the key: a frontend without the input handler's switch runs it.
  s.runKey("?");
  assert.match(strip(s.infos.at(-1)!), /^\?: explain · claude-code · read-only$/);
  assert.deepEqual(s.errors, []);
});

test("/<key> with no field or backend says so, with what it takes, and saves nothing", async () => {
  const s = await setup({ "-": { backend: "claude-code" } });
  const before = { ...s.keys() };
  s.runKey("-", "nope");
  s.runKey("-", "claude-code please");
  const wanted = "/-: no field or backend \"nope\" (fields: backend, model, access, web, history, color, prompt, " +
    "prompt-mode, label, remove; backends: ash, claude-code, pi)";
  assert.deepEqual(s.errors, [wanted, wanted.replace("\"nope\"", "\"claude-code\"")]);
  assert.deepEqual(s.keys(), before, "nothing saved");
});

test("/<key> opens the key's menu: print first, then the rows /settings keys <key> opens; a field the same values", async () => {
  const s = await setup();
  const rows = s.keyMenu("?");
  assert.equal(rows.length, s.menu("? ").length + 1);
  assert.equal(rows[0]!.name, "print");
  assert.equal(rows[0]!.description, "the key's card: backend, model, access, colour, the whole prompt, its settings.json entry");
  assert.deepEqual(rows.slice(1).map((row) => row.name), s.menu("? ").map((row) => row.name.slice(2)));
  assert.deepEqual(rows.slice(1).map((row) => row.description), s.menu("? ").map((row) => row.description));
  assert.equal(s.keyMenu("?", "access nope").length, 0, "nothing after a value");

  const values = (items: Array<{ name: string; description?: string }>) =>
    items.map((row) => [row.name.split(" ").pop(), row.description]);
  assert.deepEqual(values(s.keyMenu("?", "access ")), values(s.menu("? access ")));
  assert.deepEqual(values(s.keyMenu("?", "backend ")), values(s.menu("? backend ")));
});

test("/<key> print draws the whole card — every line of the prompt — then the key's settings.json entry", async () => {
  const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} of the prompt.`);
  const entry = { label: "fix", backend: "claude-code", systemPrompt: lines.join("\n"), share: false };
  const s = await setup({ "-": entry });
  s.runKey("-", "print");
  const printed = strip(s.infos.at(-1)!);
  assert.match(printed, /backend\s+claude-code/);
  assert.match(printed, /model\s+the backend's current model/);
  assert.match(printed, /access\s+read-write/);
  assert.match(printed, /history\s+on/);
  assert.match(printed, /shares\s+no/);
  assert.match(printed, /colour\s+■/);
  assert.match(printed, /prompt\s+adds to the backend's own:/);
  for (const line of lines) assert.ok(printed.includes(line), `the whole prompt, no cut: ${line}`);

  assert.match(printed, /agentModes\["-"\] in settings\.json:\n {2}\{/);
  const json = JSON.stringify(entry, null, 2).split("\n").map((line) => `  ${line}`).join("\n");
  assert.ok(printed.includes(json), "the entry as settings.json writes it, indented");
  assert.match(s.infos.at(-1)!, / {2}\x1b\[2m\{/, "dimmed, so the card above stays the thing you read");
  assert.deepEqual(s.errors, []);
});

test("/<key> print of a key without an entry says so; an alias prints its own entry and the card it opens", async () => {
  const s = await setup({ "#": ">" });
  s.runKey(">", "print");
  const builtin = strip(s.infos.at(-1)!);
  assert.match(builtin, /agentModes\[">"\]: none — the built-in key/);
  assert.match(builtin, /keys\s+>, also #/);
  assert.match(builtin, /shares\s+yes/);

  s.runKey("#", "print");
  const alias = strip(s.infos.at(-1)!);
  assert.match(alias, /agentModes\["#"\] in settings\.json:\n {2}">"/);
  assert.match(alias, /keys\s+>, also #/, "the card of the mode it opens");
  assert.match(alias, /backend\s+/);
  assert.equal(s.reloads.length, 0, "printing changes nothing");
  assert.deepEqual(s.errors, []);
});

// ── the >> entry (the compare prompt's second model) ─────────────

test("agent-modes:save with key >> saves the second model; other fields of the entry stay", async () => {
  const s = await setup({ ">>": { label: "side by side", model: "old" } });
  s.core.bus.emit("agent-modes:save", {
    key: ">>",
    model: { backend: "ash", id: "qwen", provider: "strata" },
  });
  assert.deepEqual(s.keys()[">>"], {
    label: "side by side",
    backend: "ash",
    model: "qwen",
    provider: "strata",
  }, "the model is saved, the label stays");
  assert.deepEqual(s.reloads, [], "the live mode has the pick: no reload");
  assert.deepEqual(s.errors, []);
});

test("agent-modes:save with key >> and no prior entry creates one", async () => {
  const s = await setup();
  s.core.bus.emit("agent-modes:save", {
    key: ">>",
    model: { backend: "ash", id: "qwen", provider: "strata" },
  });
  assert.deepEqual(s.keys()[">>"], { backend: "ash", model: "qwen", provider: "strata" });
  assert.deepEqual(s.errors, []);
});

test("a >> entry does not break /settings keys: no row, no />> command, menus work", async () => {
  const s = await setup({ ">>": { backend: "ash", model: "qwen", provider: "strata" } });

  // The keys menu lists the same keys as without the entry.
  const items = s.menu("");
  assert.deepEqual(items.map((i) => i.name), [">", "?", "new"]);
  assert.ok(!items.some((i) => i.name.includes(">>")), ">> is not listed");

  // The summary does not name >> either.
  s.run("");
  assert.doesNotMatch(strip(s.infos.at(-1)!), />>/);

  // No />> command is registered.
  const commands = s.commands().map((item) => item.name);
  assert.ok(!commands.some((name) => name.includes(">>")), "no />> command");

  // /settings keys >> is refused as not a key, without breaking anything.
  s.run(">> model x");
  assert.match(s.errors.at(-1)!, /no key ">>"/);

  // The other keys still work.
  s.run("? access r");
  assert.deepEqual(s.keys()["?"], { label: "explain", readOnly: true });
  assert.deepEqual(s.errors.length, 1, "only the >> error");
});
