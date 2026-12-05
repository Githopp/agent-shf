import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-slash-menu-"));

const { createCore } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
type AppConfig = import("../../src/shell/host-types.js").AppConfig;

const MODELS = [
  { id: "alpha", provider: "one" },
  { id: "beta", provider: "one" },
  { id: "beta", provider: "two" },
];

function setup(opts: { select?: (o: any) => Promise<string | undefined> } = {}) {
  const core = createCore({} as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  core.bus.onPipe("config:get-models", () => ({ models: MODELS, active: { id: "beta", provider: "two" } }));
  const switched: { id: string; provider?: string }[] = [];
  const infos: string[] = [];
  const selects: any[] = [];
  core.bus.on("config:switch-model", (e) => { switched.push({ id: e.id, provider: e.provider }); });
  core.bus.on("ui:info", (e) => { infos.push(e.message); });
  if (opts.select) {
    const select = opts.select;
    ctx.define("ui:select", (o: any) => { selects.push(o); return select(o); });
  }
  return { core, ctx, bus: core.bus, switched, infos, selects };
}

const tick = () => new Promise((r) => setImmediate(r));

test("bare /model opens the frontend's menu on the active model and switches to the pick", async () => {
  const s = setup({ select: async () => "alpha" });
  s.bus.emit("command:execute", { name: "/model", args: "" });
  await tick();
  assert.equal(s.selects.length, 1);
  assert.deepEqual(s.selects[0].items.map((i: any) => i.value), ["alpha", "beta@one", "beta@two"]);
  assert.equal(s.selects[0].selected, "beta@two");
  assert.deepEqual(s.switched, [{ id: "alpha", provider: "one" }]);
});

test("cancelling the menu runs nothing", async () => {
  const s = setup({ select: async () => undefined });
  s.bus.emit("command:execute", { name: "/model", args: "" });
  await tick();
  assert.equal(s.selects.length, 1);
  assert.deepEqual(s.switched, []);
  assert.deepEqual(s.infos, []);
});

test("/model with an argument switches directly, without a menu", async () => {
  const s = setup({ select: async () => "alpha" });
  s.bus.emit("command:execute", { name: "/model", args: "beta@one" });
  await tick();
  assert.equal(s.selects.length, 0);
  assert.deepEqual(s.switched, [{ id: "beta", provider: "one" }]);
});

test("without a menu-capable frontend, bare /model reports the current model", async () => {
  const s = setup();
  s.bus.emit("command:execute", { name: "/model", args: "" });
  await tick();
  assert.deepEqual(s.infos, ["Model: beta [two]"]);
  assert.deepEqual(s.switched, []);
});

test("argument autocomplete comes from the same choices and marks the active one", () => {
  const s = setup();
  const { items } = s.bus.emitPipe("autocomplete:request", { buffer: "/model ", command: "/model", commandArgs: "", items: [] });
  assert.deepEqual(items.map((i) => i.name), ["/model alpha", "/model beta@one", "/model beta@two"]);
  assert.deepEqual(items.map((i) => !!i.active), [false, false, true]);
  const filtered = s.bus.emitPipe("autocomplete:request", { buffer: "/model al", command: "/model", commandArgs: "al", items: [] });
  assert.deepEqual(filtered.items.map((i) => i.name), ["/model alpha"]);
});

test("an extension command with options gets the same menu", async () => {
  const s = setup({ select: async () => "loud" });
  const ran: string[] = [];
  s.ctx.registerCommand("volume", "Set the volume", (args) => { ran.push(args); }, {
    options: () => [{ value: "quiet" }, { value: "loud", active: true }],
  });
  s.bus.emit("command:execute", { name: "/volume", args: "" });
  await tick();
  assert.equal(s.selects[0].selected, "loud");
  assert.deepEqual(ran, ["loud"]);

  const { items } = s.bus.emitPipe("autocomplete:request", { buffer: "/volume ", command: "/volume", commandArgs: "", items: [] });
  assert.deepEqual(items.map((i) => i.name), ["/volume quiet", "/volume loud"]);
});

/** A /set command whose menu goes key → field → value, with a label to type. */
function withSetCommand(s: ReturnType<typeof setup>): string[] {
  const ran: string[] = [];
  s.bus.emit("command:register", {
    name: "/set",
    description: "set a key",
    handler: (args) => { ran.push(args); },
    menu: (words) => {
      if (words.length === 0) return [{ value: "?", description: "explain" }, { value: "-", description: "claude" }];
      if (words.length === 1) return [{ value: "access" }, { value: "label", edit: true }];
      if (words.length === 2 && words[1] === "access") return [{ value: "rw" }, { value: "t", active: true }];
      return [];
    },
  });
  return ran;
}

test("a command menu completes one word at a time, after the words already chosen", () => {
  const s = setup();
  withSetCommand(s);
  const ask = (args: string) => s.bus.emitPipe("autocomplete:request", {
    buffer: `/set ${args}`, command: "/set", commandArgs: args, items: [],
  }).items;
  assert.deepEqual(ask("").map((i) => i.name), ["/set ?", "/set -"]);
  assert.ok(ask("").every((i) => i.menu), "menu items say so, so the shell opens their next level");
  assert.deepEqual(ask("? ").map((i) => [i.name, !!i.edit]), [["/set ? access", false], ["/set ? label", true]]);
  assert.deepEqual(ask("? ac").map((i) => i.name), ["/set ? access"]);
  assert.deepEqual(ask("? access ").map((i) => [i.name, !!i.active]), [["/set ? access rw", false], ["/set ? access t", true]]);
  assert.deepEqual(ask("? access t "), []);
});

test("menu choices can be advised through command-menu:<name>", () => {
  const s = setup();
  withSetCommand(s);
  s.ctx.advise("command-menu:/set", (next, words: string[]) =>
    words.length === 0 ? [...next(words), { value: "@", description: "free" }] : next(words));
  const { items } = s.bus.emitPipe("autocomplete:request", { buffer: "/set ", command: "/set", commandArgs: "", items: [] });
  assert.deepEqual(items.map((i) => i.name), ["/set ?", "/set -", "/set @"]);
});

test("with a select menu, each pick opens the next level until the words are complete; edit picks are left out", async () => {
  const picks = ["?", "access", "t"];
  const s = setup({ select: async () => picks.shift() });
  const ran = withSetCommand(s);
  s.bus.emit("command:execute", { name: "/set", args: "" });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(s.selects.map((o) => o.items.map((i: any) => i.value)), [["?", "-"], ["access"], ["rw", "t"]]);
  assert.equal(s.selects[2].selected, "t");
  assert.deepEqual(ran, ["? access t"]);

  // Started part way, the menu picks up from the words given.
  const more = setup({ select: async () => "rw" });
  const ranMore = withSetCommand(more);
  more.bus.emit("command:execute", { name: "/set", args: "- access" });
  for (let i = 0; i < 3; i++) await tick();
  assert.deepEqual(ranMore, ["- access rw"]);
});
