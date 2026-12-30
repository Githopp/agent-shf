/** Switching to a backend that cannot start: the one before it stays in use,
 *  and the broken one is never saved as the default. */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../src/shell/host-types.js";

const home = mkdtempSync(join(tmpdir(), "agent-sh-backend-switch-test-"));
process.env.AGENT_SH_HOME = home;

const { createCore } = await import("../../src/core/index.js");
const { mountAgentModes } = await import("../../src/shell/agent-modes.js");

/** A core on "ash", with the calls each backend got in `log`. */
async function coreOnAsh(startPi: () => Promise<void>) {
  const core = createCore({} as AppConfig);
  const log: string[] = [];
  const errors: string[] = [];
  core.bus.on("ui:error", (e) => errors.push(e.message));
  const add = (name: string, start: () => Promise<void>): void => {
    core.bus.emit("agent:register-backend", {
      name,
      start: async () => { log.push(`start ${name}`); await start(); },
      kill: () => { log.push(`kill ${name}`); },
    });
  };
  add("ash", async () => {});
  add("pi", startPi);
  add("claude-code", async () => {});
  await core.activateBackend("ash");
  log.length = 0;
  const active = (): string | undefined => (core.handlers.call("backend:active") as { name: string } | null)?.name;
  const savedDefault = (): unknown => existsSync(join(home, "settings.json"))
    ? JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).defaultBackend
    : undefined;
  return { core, log, errors, active, savedDefault };
}

const broken = async (): Promise<void> => { throw new Error("pi is not installed"); };

test("a backend that cannot start: the one before it runs again, asked once or twice", async () => {
  const h = await coreOnAsh(broken);
  for (const attempt of ["first", "second"]) {
    h.log.length = 0;
    h.errors.length = 0;
    assert.equal(await h.core.handlers.call("backend:activate", "pi"), false, `${attempt} try: refused`);
    assert.equal(h.active(), "ash", `${attempt} try: ash is active`);
    assert.deepEqual(h.log, ["kill ash", "start pi", "kill pi", "start ash"], `${attempt} try`);
    assert.match(h.errors.join("\n"), /pi failed to start: pi is not installed \(still on ash\)/);
    assert.equal(h.savedDefault(), undefined, `${attempt} try: never saved as the default`);
  }
});

test("a switch made while a broken backend still starts wins", async () => {
  let fail!: (err: Error) => void;
  const h = await coreOnAsh(() => new Promise((_, reject) => { fail = reject; }));
  const first = h.core.handlers.call("backend:activate", "pi", { persist: false });
  assert.equal(await h.core.handlers.call("backend:activate", "claude-code", { persist: false }), true);
  fail(new Error("too late"));
  assert.equal(await first, false);
  assert.equal(h.active(), "claude-code");
  assert.deepEqual(h.log, ["kill ash", "start pi", "kill pi", "start claude-code"], "ash is not started beside it");
});

test("the first backend cannot start: the error reaches the caller, and none is active", async () => {
  const core = createCore({} as AppConfig);
  core.bus.emit("agent:register-backend", { name: "pi", start: broken, kill: () => {} });
  await assert.rejects(core.activateBackend("pi"), /pi is not installed/);
  assert.equal(core.handlers.call("backend:active"), null);
});

test("after a failed /backend the keys go back to your backend, not to the broken one", async () => {
  const h = await coreOnAsh(broken);
  const mounted = mountAgentModes(h.core.bus, () => ({}), {
    call: (name: string, ...args: unknown[]) => h.core.handlers.call(name, ...args),
  });
  assert.equal(mounted.homeBackend(), "ash");
  for (const name of ["pi", "pi", "no-such-backend"]) {
    h.core.bus.emit("config:switch-backend", { name });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mounted.homeBackend(), "ash", `after /backend ${name}`);
  }
  h.core.bus.emit("config:switch-backend", { name: "claude-code" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mounted.homeBackend(), "claude-code", "a switch that works still moves it");
});
