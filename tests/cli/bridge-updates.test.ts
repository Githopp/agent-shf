import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// CONFIG_DIR is read when settings.js loads: point it at a scratch home first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-bridge-updates-"));
process.env.AGENT_SH_HOME = home;
delete process.env.AGENT_SH_NO_AUTO_UPDATE;

const updates = await import("../../src/cli/bridge-updates.js");
const settings = await import("../../src/core/settings.js");
type UpdaterIO = import("../../src/cli/bridge-updates.js").UpdaterIO;

const EXT = path.join(home, "extensions");
const BRIDGES = path.join(home, "bridges");
const bundled = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-bundled-"));

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fakeSdk(dir: string, version: string): void {
  writeFile(path.join(dir, "node_modules", "sdk-a", "package.json"), JSON.stringify({ name: "sdk-a", version }));
}

/** A bundled bridge whose SDK is "sdk-a", and a plain `agent-sh install` copy of it on 1.0.0. */
function setup(name: string): void {
  const src = path.join(bundled, name);
  writeFile(path.join(src, "package.json"), JSON.stringify({
    name, type: "module", main: "index.ts",
    "agent-sh": { sdk: ["sdk-a"] },
    dependencies: { "sdk-a": "^1.0.0" },
  }));
  writeFile(path.join(src, "index.ts"), `import { a } from "sdk-a";\nexport default function activate() {}\n`);
  const installed = path.join(EXT, name);
  fs.cpSync(src, installed, { recursive: true });
  fakeSdk(installed, "1.0.0");
}

function io(overrides: Partial<UpdaterIO> = {}): UpdaterIO & { installs: string[] } {
  const installs: string[] = [];
  return {
    installs,
    latestVersion: async () => "2.0.0",
    npmInstall: async (dir, specs) => { installs.push(...specs); fakeSdk(dir, "2.0.0"); },
    checkExports: async () => {},
    ...overrides,
  };
}

function only(name: string) {
  return { force: true, only: name, bundledDir: bundled };
}

test("an outdated plain install is built anew and switched to on the next start", async () => {
  setup("alpha-bridge");
  const fake = io();
  const results = await updates.runBridgeUpdateCheck({ ...only("alpha-bridge"), io: fake });
  assert.equal(results?.[0]?.status, "staged");
  assert.deepEqual(fake.installs, ["sdk-a@latest"]);

  // Nothing changes until the next start applies it.
  assert.ok(fs.lstatSync(path.join(EXT, "alpha-bridge")).isDirectory());
  const messages = updates.applyPendingBridgeUpdates();
  assert.deepEqual(messages, ["updated alpha-bridge: sdk-a 1.0.0 → 2.0.0, bridge code refreshed"]);

  const entry = path.join(EXT, "alpha-bridge");
  assert.ok(fs.lstatSync(entry).isSymbolicLink());
  const real = fs.realpathSync(entry);
  assert.ok(real.startsWith(path.join(fs.realpathSync(BRIDGES), "alpha-bridge") + path.sep));
  assert.equal(JSON.parse(fs.readFileSync(path.join(real, "node_modules/sdk-a/package.json"), "utf8")).version, "2.0.0");
  // The old copy stays as the rollback version.
  const kept = fs.readdirSync(path.join(BRIDGES, "alpha-bridge")).filter((n) => n.startsWith("previous-"));
  assert.equal(kept.length, 1);

  // Now current: a second check builds nothing.
  const again = await updates.runBridgeUpdateCheck({ ...only("alpha-bridge"), io: io() });
  assert.equal(again?.[0]?.status, "up-to-date");
  assert.deepEqual(updates.applyPendingBridgeUpdates(), []);
});

test("a second update replaces the link and keeps one previous version", async () => {
  setup("beta-bridge");
  await updates.runBridgeUpdateCheck({ ...only("beta-bridge"), io: io() });
  updates.applyPendingBridgeUpdates();
  const first = fs.realpathSync(path.join(EXT, "beta-bridge"));

  const fake = io({
    latestVersion: async () => "3.0.0",
    npmInstall: async (dir) => { fakeSdk(dir, "3.0.0"); },
  });
  await new Promise((r) => setTimeout(r, 5)); // distinct version ids
  const results = await updates.runBridgeUpdateCheck({ ...only("beta-bridge"), io: fake });
  assert.equal(results?.[0]?.status, "staged");
  assert.deepEqual(updates.applyPendingBridgeUpdates(), ["updated beta-bridge: sdk-a 2.0.0 → 3.0.0"]);

  const second = fs.realpathSync(path.join(EXT, "beta-bridge"));
  assert.notEqual(second, first);
  // current + previous survive; the original plain copy is pruned.
  const dirs = fs.readdirSync(path.join(BRIDGES, "beta-bridge"), { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => path.join(BRIDGES, "beta-bridge", e.name)).map((p) => fs.realpathSync(p));
  assert.deepEqual(dirs.sort(), [first, second].sort());
});

test("a build that fails its export check leaves the install alone and is reported once", async () => {
  setup("gamma-bridge");
  const fake = io({ checkExports: async () => { throw new Error("missing exports: sdk-a: a"); } });
  const results = await updates.runBridgeUpdateCheck({ ...only("gamma-bridge"), io: fake });
  assert.equal(results?.[0]?.status, "failed");

  const messages = updates.applyPendingBridgeUpdates();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /^couldn't update gamma-bridge: missing exports: sdk-a: a/);
  assert.deepEqual(updates.applyPendingBridgeUpdates(), []);
  assert.ok(fs.lstatSync(path.join(EXT, "gamma-bridge")).isDirectory());
  const leftovers = fs.readdirSync(path.join(BRIDGES, "gamma-bridge"));
  assert.deepEqual(leftovers, []);
});

test("a bridge linked from the Nix store is never touched", async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-fake-store-"));
  const prev = process.env.NIX_STORE_DIR;
  process.env.NIX_STORE_DIR = fs.realpathSync(store);
  try {
    setup("delta-bridge");
    const inStore = path.join(store, "abc-delta-bridge");
    fs.renameSync(path.join(EXT, "delta-bridge"), inStore);
    fs.symlinkSync(inStore, path.join(EXT, "delta-bridge"));
    const fake = io();
    const results = await updates.runBridgeUpdateCheck({ ...only("delta-bridge"), io: fake });
    assert.equal(results?.[0]?.status, "managed");
    assert.deepEqual(fake.installs, []);
  } finally {
    if (prev === undefined) delete process.env.NIX_STORE_DIR;
    else process.env.NIX_STORE_DIR = prev;
  }
});

test("an unanswered version lookup is retried on the next start, a finished check waits a day", async () => {
  setup("epsilon-bridge");
  fs.rmSync(path.join(BRIDGES, "state.json"), { force: true });
  const offline = io({ latestVersion: async () => { throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org"); } });
  const first = await updates.runBridgeUpdateCheck({ only: "epsilon-bridge", bundledDir: bundled, io: offline });
  assert.equal(first?.[0]?.status, "failed");
  assert.equal(fs.existsSync(path.join(BRIDGES, "state.json")), false);
  // Offline is not an update failure worth reporting at startup.
  assert.deepEqual(updates.applyPendingBridgeUpdates(), []);

  const online = await updates.runBridgeUpdateCheck({ only: "epsilon-bridge", bundledDir: bundled, io: io() });
  assert.equal(online?.[0]?.status, "staged");
  const throttled = await updates.runBridgeUpdateCheck({ only: "epsilon-bridge", bundledDir: bundled, io: io() });
  assert.deepEqual(throttled, []);
  updates.applyPendingBridgeUpdates();
});

test("background updates: on by default, off under Nix unless settings force them, off by env", () => {
  const settingsFile = path.join(home, "settings.json");
  const prevStore = process.env.NIX_STORE_DIR;
  try {
    fs.rmSync(settingsFile, { force: true });
    settings.reloadSettings();
    assert.equal(updates.autoUpdatePolicy().enabled, true);

    // Pretend agent-sh's own package root (this checkout) lives in the store.
    process.env.NIX_STORE_DIR = path.dirname(fs.realpathSync(process.cwd()));
    assert.equal(updates.autoUpdatePolicy().enabled, false);
    assert.match(updates.autoUpdatePolicy().reason, /Nix store/);

    writeFile(settingsFile, JSON.stringify({ autoUpdate: true }));
    settings.reloadSettings();
    assert.equal(updates.autoUpdatePolicy().enabled, true);

    writeFile(settingsFile, JSON.stringify({ autoUpdate: false }));
    settings.reloadSettings();
    delete process.env.NIX_STORE_DIR;
    assert.equal(updates.autoUpdatePolicy().enabled, false);

    fs.rmSync(settingsFile, { force: true });
    settings.reloadSettings();
    process.env.AGENT_SH_NO_AUTO_UPDATE = "1";
    assert.equal(updates.autoUpdatePolicy().enabled, false);
  } finally {
    delete process.env.AGENT_SH_NO_AUTO_UPDATE;
    if (prevStore === undefined) delete process.env.NIX_STORE_DIR;
    else process.env.NIX_STORE_DIR = prevStore;
    fs.rmSync(settingsFile, { force: true });
    settings.reloadSettings();
  }
});

test("uninstall forgets stored versions", async () => {
  setup("zeta-bridge");
  await updates.runBridgeUpdateCheck({ ...only("zeta-bridge"), io: io() });
  updates.applyPendingBridgeUpdates();
  assert.ok(fs.existsSync(path.join(BRIDGES, "zeta-bridge")));
  updates.forgetBridgeVersions("zeta-bridge");
  assert.equal(fs.existsSync(path.join(BRIDGES, "zeta-bridge")), false);
});

test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(bundled, { recursive: true, force: true });
});
