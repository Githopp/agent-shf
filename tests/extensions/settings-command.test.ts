/** /settings: one menu over the sections extensions register (keys, backend, theme …). */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-settings-command-"));

const { createCore, createSettingsService } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
type AppConfig = import("../../src/core/types.js").AppConfig;

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

async function setup(opts: { select?: (o: any) => Promise<string | undefined> } = {}) {
  const settings = createSettingsService({});
  const core = createCore({ settingsService: settings } as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  for (const name of ["ash", "pi"]) {
    core.bus.emit("agent:register-backend", { name, kill: () => {} });
  }
  await core.activateBackend();
  const infos: string[] = [];
  const errors: string[] = [];
  const selects: any[] = [];
  core.bus.on("ui:info", ({ message }) => infos.push(strip(message)));
  core.bus.on("ui:error", ({ message }) => errors.push(message));
  if (opts.select) {
    const select = opts.select;
    ctx.define("ui:select", (o: any) => { selects.push(o); return select(o); });
  }
  const menu = (args: string) => core.bus.emitPipe("autocomplete:request", {
    buffer: `/settings ${args}`, command: "/settings", commandArgs: args, items: [],
  }).items.map((item) => ({ ...item, name: item.name.slice("/settings ".length) }));
  const run = (args: string) => core.bus.emit("command:execute", { name: "/settings", args });
  return { core, ctx, settings, infos, errors, selects, menu, run };
}

/** A section that records what it ran. */
function volume(order?: number) {
  const ran: string[] = [];
  return {
    ran,
    section: {
      name: "volume",
      ...(order !== undefined ? { order } : {}),
      description: () => "loud — how loud",
      menu: (words: string[]) => (words.length === 0 ? [{ value: "quiet" }, { value: "loud", active: true }] : []),
      handler: (args: string) => { ran.push(args); },
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test("/settings lists the sections in their order, each with its line; each opens its own menu", async () => {
  const s = await setup();
  const v = volume(10);
  s.core.bus.emit("settings:register-section", v.section);
  const top = s.menu("");
  assert.deepEqual(top.map((i) => i.name), ["volume", "backend"], "volume (10) before backend (20)");
  assert.equal(top[0]!.description, "loud — how loud");
  assert.ok(top.every((i) => i.menu), "each row opens its next menu");
  assert.deepEqual(s.menu("volume ").map((i) => [i.name, !!i.active]), [["volume quiet", false], ["volume loud", true]]);
  assert.deepEqual(s.menu("volume loud "), []);
});

test("/settings <section> <words> runs the section with the words, as typed", async () => {
  const s = await setup();
  const v = volume();
  s.core.bus.emit("settings:register-section", v.section);
  s.run("volume  quiet  and  more");
  s.run("volume");
  assert.deepEqual(v.ran, ["quiet  and  more", ""]);
});

test("bare /settings sums up every section; an unknown section is refused with the list", async () => {
  const s = await setup();
  s.core.bus.emit("settings:register-section", volume().section);
  s.run("");
  assert.equal(s.infos.at(-1), [
    "Settings:",
    "  backend  ash — your backend (installed: ash, pi)",
    "  volume   loud — how loud",
  ].join("\n"));
  s.run("colour red");
  assert.equal(s.errors.at(-1), '/settings: no section "colour" (sections: backend, volume)');
});

test("a section unregistered is gone; registered again by name, it is replaced", async () => {
  const s = await setup();
  s.core.bus.emit("settings:register-section", volume().section);
  s.core.bus.emit("settings:register-section", { ...volume().section, description: () => "quiet" });
  assert.deepEqual(s.menu("").map((i) => [i.name, i.description]), [["backend", s.menu("")[0]!.description], ["volume", "quiet"]]);
  s.core.bus.emit("settings:unregister-section", { name: "volume" });
  assert.deepEqual(s.menu("").map((i) => i.name), ["backend"]);
});

test("backend: the installed backends, yours marked; a pick switches and saves it", async () => {
  const s = await setup();
  assert.deepEqual(s.menu("backend ").map((i) => [i.name, !!i.active]), [["backend ash", true], ["backend pi", false]]);
  s.run("backend pi");
  await tick();
  assert.equal(s.settings.get().defaultBackend, "pi");
  assert.deepEqual(s.menu("backend ").map((i) => [i.name, !!i.active]), [["backend ash", false], ["backend pi", true]]);
  s.run("backend");
  assert.equal(s.infos.at(-1), "Your backend: pi (installed: ash, pi)");
});

test("backend: a frontend that keeps your backend apart from the active one (backend:home) is asked", async () => {
  const s = await setup();
  s.ctx.define("backend:home", () => "pi");
  assert.deepEqual(s.menu("backend ").filter((i) => i.active).map((i) => i.name), ["backend pi"]);
  assert.equal(s.menu("").find((i) => i.name === "backend")!.description,
    "pi — your backend; a key without a backend of its own asks it (installed: ash, pi)");
});

test("with a select menu, bare /settings picks a section, then its value, and runs it", async () => {
  const picks = ["volume", "quiet"];
  const s = await setup({ select: async () => picks.shift() });
  const v = volume();
  s.core.bus.emit("settings:register-section", v.section);
  s.run("");
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual(s.selects.map((o) => o.items.map((i: any) => i.value)), [["backend", "volume"], ["quiet", "loud"]]);
  assert.deepEqual(v.ran, ["quiet"]);
});
