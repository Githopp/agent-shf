/**
 * Updates for installed bundled bridges with SDK packages (today
 * claude-code-bridge).
 *
 * A bridge's package.json names its SDK packages under
 * `"agent-sh": { "sdk": [...] }`. Once a day an interactive agent-sh start
 * spawns a detached worker that, per installed bridge, compares the installed
 * SDKs with the newest npm releases and the installed source with the bundled
 * one. When either moved on it builds a complete new tree with the SDKs at
 * @latest, checks that they still export every name the bridge imports, and
 * leaves it pending. The next start switches to it before extensions load.
 *
 * Layout under ~/.agent-sh:
 *   extensions/<name>            symlink -> bridges/<name>/<id> (after the first update)
 *   bridges/<name>/<id>/         one complete extension tree per version
 *   bridges/<name>/pending.json  a built version waiting for the next start
 *   bridges/<name>/failed.json   the last failed attempt, reported once
 *   bridges/state.json           { lastCheck }
 *   bridges/.lock                held by the one worker running at a time
 *   bridges/update.log           worker output
 *
 * Every version lives in its own directory and the extension entry is a
 * symlink: Node resolves module paths through it to the real directory, so a
 * running agent-sh keeps loading (lazy imports included) from the tree it
 * started with while the link moves on for the next start.
 *
 * Nix: a bridge that resolves into the Nix store is never touched, and when
 * agent-sh itself runs from the store, background updates are off unless
 * settings say "autoUpdate": true — the flake input and a rebuild deliver
 * new versions there.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, getSettings } from "../core/settings.js";
import {
  BUNDLED_DIR,
  EXT_DIR,
  PACKAGE_ROOT,
  makeTreeWritable,
  rewriteFileDeps,
  syncAgentShVersion,
} from "./extension-tree.js";

export const BRIDGES_DIR = path.join(CONFIG_DIR, "bridges");
const STATE_FILE = path.join(BRIDGES_DIR, "state.json");
const LOCK_FILE = path.join(BRIDGES_DIR, ".lock");
const LOG_FILE = path.join(BRIDGES_DIR, "update.log");
/** Written into every installed bridge tree: what it was built from. */
const STAMP = ".agent-sh-bridge.json";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 60 * 60 * 1000;
const WORKER = fileURLToPath(new URL("./bridge-update-worker.js", import.meta.url));

export interface BridgeSource {
  name: string;
  /** The bundled source directory. */
  source: string;
  sdk: string[];
}

interface Stamp {
  source: string;
  sdk: Record<string, string | null>;
}

interface Pending {
  id: string;
  changes: { pkg: string; from: string | null; to: string | null }[];
  sourceChanged: boolean;
}

/** What the updater needs from the outside world; tests replace it. */
export interface UpdaterIO {
  /** The newest published version of an npm package. */
  latestVersion(pkg: string): Promise<string>;
  /** `npm install` in dir, plus extra specs such as "pkg@latest". */
  npmInstall(dir: string, specs: string[]): Promise<void>;
  /** Rejects when the SDKs in dir lack a name the bridge's index imports. */
  checkExports(dir: string, pkgs: string[]): Promise<void>;
}

export type CheckResult =
  | { name: string; status: "not-installed" }
  | { name: string; status: "managed"; reason: string }
  | { name: string; status: "up-to-date" }
  | { name: string; status: "staged"; pending: Pending }
  | { name: string; status: "failed"; message: string };

// ── Policy ──────────────────────────────────────────────────────

function nixStoreDir(): string {
  return process.env.NIX_STORE_DIR || "/nix/store";
}

function realpathOrSelf(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

export function inNixStore(p: string): boolean {
  return realpathOrSelf(p).startsWith(nixStoreDir() + path.sep);
}

/** Whether agent-sh may update bridges in the background, and why. */
export function autoUpdatePolicy(): { enabled: boolean; reason: string } {
  if (process.env.AGENT_SH_NO_AUTO_UPDATE) {
    return { enabled: false, reason: "AGENT_SH_NO_AUTO_UPDATE is set" };
  }
  const setting = getSettings().autoUpdate;
  if (setting === false) return { enabled: false, reason: "\"autoUpdate\": false in settings.json" };
  if (setting === true) return { enabled: true, reason: "\"autoUpdate\": true in settings.json" };
  if (inNixStore(PACKAGE_ROOT)) {
    return { enabled: false, reason: "agent-sh runs from the Nix store; update the flake input and rebuild instead" };
  }
  return { enabled: true, reason: "default" };
}

// ── Bridges and their installs ──────────────────────────────────

export function bundledBridges(bundledDir: string = BUNDLED_DIR): BridgeSource[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(bundledDir, { withFileTypes: true }); } catch { return []; }
  const out: BridgeSource[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const source = path.join(bundledDir, e.name);
    const sdk = readSdkList(source);
    if (sdk.length > 0) out.push({ name: e.name, source, sdk });
  }
  return out;
}

function readSdkList(dir: string): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
    const sdk = pkg?.["agent-sh"]?.sdk;
    return Array.isArray(sdk) ? sdk.filter((s: unknown): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

type Install =
  | { kind: "missing" }
  | { kind: "managed"; reason: string }
  | { kind: "plain"; dir: string }
  | { kind: "versioned"; dir: string };

function bridgeHome(name: string): string {
  return path.join(BRIDGES_DIR, name);
}

function inspectInstall(name: string): Install {
  const entry = path.join(EXT_DIR, name);
  const st = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!st) return { kind: "missing" };
  const real = realpathOrSelf(entry);
  if (inNixStore(real)) return { kind: "managed", reason: "installed from the Nix store" };
  if (st.isSymbolicLink()) {
    if (real.startsWith(bridgeHome(name) + path.sep)) return { kind: "versioned", dir: real };
    return { kind: "managed", reason: `links to ${real}, which agent-sh does not manage` };
  }
  if (!st.isDirectory()) return { kind: "managed", reason: "not a directory install" };
  try {
    fs.accessSync(entry, fs.constants.W_OK);
  } catch {
    return { kind: "managed", reason: "not writable" };
  }
  const deps = readJson<{ dependencies?: Record<string, string> }>(path.join(entry, "package.json"))?.dependencies;
  if (deps?.["agent-sh"] === `file:${PACKAGE_ROOT}`) {
    return { kind: "managed", reason: "installed with --dev against a local agent-sh" };
  }
  return { kind: "plain", dir: entry };
}

/** Content hash of a source tree, minus what an install adds or rewrites. */
function hashTree(root: string): string {
  const hash = crypto.createHash("sha256");
  const walk = (dir: string, rel: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === STAMP) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (relPath === "package-lock.json") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, relPath);
      else if (e.isFile()) {
        hash.update(relPath).update("\0").update(fs.readFileSync(full)).update("\0");
      }
    }
  };
  walk(root, "");
  return hash.digest("hex");
}

function installedVersion(dir: string, pkg: string): string | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", pkg, "package.json"), "utf-8"));
    return typeof p.version === "string" ? p.version : null;
  } catch {
    return null;
  }
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")) as T; } catch { return null; }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Record what an installed bridge tree was built from. No-op for
 *  extensions that declare no SDK packages. */
export function writeBridgeStamp(target: string, source: string): void {
  const sdk = readSdkList(source);
  if (sdk.length === 0) return;
  const stamp: Stamp = {
    source: hashTree(source),
    sdk: Object.fromEntries(sdk.map((p) => [p, installedVersion(target, p)])),
  };
  writeJson(path.join(target, STAMP), stamp);
}

/** Drop every stored version of a bridge (on uninstall). */
export function forgetBridgeVersions(name: string): void {
  if (!name || name.includes("/") || name.startsWith(".")) return;
  fs.rmSync(bridgeHome(name), { recursive: true, force: true });
}

// ── Checking and building ───────────────────────────────────────

async function checkBridge(bridge: BridgeSource, io: UpdaterIO): Promise<CheckResult> {
  const install = inspectInstall(bridge.name);
  if (install.kind === "missing") return { name: bridge.name, status: "not-installed" };
  if (install.kind === "managed") return { name: bridge.name, status: "managed", reason: install.reason };

  const stamp = readJson<Stamp>(path.join(install.dir, STAMP));
  const sourceHash = hashTree(bridge.source);
  const sourceChanged = stamp?.source !== sourceHash;
  const changes: Pending["changes"] = [];
  for (const pkg of bridge.sdk) {
    const from = installedVersion(install.dir, pkg);
    const to = await io.latestVersion(pkg);
    if (from !== to) changes.push({ pkg, from, to });
  }
  if (!sourceChanged && changes.length === 0) return { name: bridge.name, status: "up-to-date" };

  const home = bridgeHome(bridge.name);
  const id = new Date().toISOString().replace(/[:.]/g, "-");
  const staging = path.join(home, `${id}.staging`);
  fs.mkdirSync(home, { recursive: true });
  // Builds a crashed worker left behind (the caller holds the lock).
  for (const e of fs.readdirSync(home)) {
    if (e.endsWith(".staging")) fs.rmSync(path.join(home, e), { recursive: true, force: true });
  }
  try {
    fs.cpSync(bridge.source, staging, {
      recursive: true,
      filter: (src) => path.basename(src) !== "node_modules",
    });
    makeTreeWritable(staging);
    rewriteFileDeps(staging, bridge.source);
    syncAgentShVersion(staging, false);
    await io.npmInstall(staging, bridge.sdk.map((p) => `${p}@latest`));
    await io.checkExports(staging, bridge.sdk);
    const built: Stamp = {
      source: sourceHash,
      sdk: Object.fromEntries(bridge.sdk.map((p) => [p, installedVersion(staging, p)])),
    };
    writeJson(path.join(staging, STAMP), built);
    fs.renameSync(staging, path.join(home, id));
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    const message = err instanceof Error ? err.message : String(err);
    writeJson(path.join(home, "failed.json"), { at: new Date().toISOString(), message });
    return { name: bridge.name, status: "failed", message };
  }

  const builtStamp = readJson<Stamp>(path.join(home, id, STAMP));
  const pending: Pending = {
    id,
    sourceChanged,
    changes: bridge.sdk
      .map((pkg) => ({ pkg, from: installedVersion(install.dir, pkg), to: builtStamp?.sdk[pkg] ?? null }))
      .filter((c) => c.from !== c.to),
  };
  // A newer build replaces one still waiting from an earlier check.
  const previous = readJson<Pending>(path.join(home, "pending.json"));
  if (previous && previous.id !== id) fs.rmSync(path.join(home, previous.id), { recursive: true, force: true });
  writeJson(path.join(home, "pending.json"), pending);
  fs.rmSync(path.join(home, "failed.json"), { force: true });
  return { name: bridge.name, status: "staged", pending };
}

function takeLock(): boolean {
  fs.mkdirSync(BRIDGES_DIR, { recursive: true });
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    const st = fs.statSync(LOCK_FILE, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      fs.rmSync(LOCK_FILE, { force: true });
      try {
        fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx" });
        return true;
      } catch { /* another worker won the race */ }
    }
    return false;
  }
}

function lastCheck(): number {
  const state = readJson<{ lastCheck?: string }>(STATE_FILE);
  const t = state?.lastCheck ? Date.parse(state.lastCheck) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/**
 * Check every installed bundled bridge and build pending updates.
 * `force` skips the once-a-day limit; `only` limits it to one bridge.
 * Returns null when another worker already holds the lock.
 */
export async function runBridgeUpdateCheck(opts: {
  force?: boolean;
  only?: string;
  io?: UpdaterIO;
  bundledDir?: string;
} = {}): Promise<CheckResult[] | null> {
  if (!opts.force && Date.now() - lastCheck() < CHECK_INTERVAL_MS) return [];
  if (!takeLock()) return null;
  try {
    const io = opts.io ?? npmIO();
    const results: CheckResult[] = [];
    // A lookup that never got an answer (offline, registry down) is retried
    // on the next start instead of a day later.
    let unanswered = false;
    for (const bridge of bundledBridges(opts.bundledDir)) {
      if (opts.only && bridge.name !== opts.only) continue;
      try {
        results.push(await checkBridge(bridge, io));
      } catch (err) {
        unanswered = true;
        results.push({ name: bridge.name, status: "failed", message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (!unanswered) writeJson(STATE_FILE, { lastCheck: new Date().toISOString() });
    return results;
  } finally {
    fs.rmSync(LOCK_FILE, { force: true });
  }
}

// ── Applying at startup ─────────────────────────────────────────

/**
 * Switch every bridge with a pending update to it, and report failed
 * attempts once. Runs before extensions load; returns lines to show.
 */
export function applyPendingBridgeUpdates(): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(BRIDGES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of names) {
    const home = bridgeHome(name);
    const failedFile = path.join(home, "failed.json");
    const failed = readJson<{ message?: string }>(failedFile);
    if (failed) {
      messages.push(`couldn't update ${name}: ${firstLine(failed.message ?? "unknown error")} (keeping the current version; see ${LOG_FILE})`);
      fs.rmSync(failedFile, { force: true });
    }

    const pendingFile = path.join(home, "pending.json");
    const pending = readJson<Pending>(pendingFile);
    if (!pending) continue;
    fs.rmSync(pendingFile, { force: true });
    const target = path.join(home, pending.id);
    const install = inspectInstall(name);
    if (!fs.existsSync(target) || install.kind === "missing" || install.kind === "managed") {
      fs.rmSync(target, { recursive: true, force: true });
      continue;
    }
    try {
      const entry = path.join(EXT_DIR, name);
      let previous: string | null = install.dir;
      if (install.kind === "plain") {
        // First update of an `agent-sh install` copy: move it aside so the
        // entry can become a link; it stays as the rollback version.
        previous = path.join(home, `previous-${pending.id}`);
        fs.renameSync(entry, previous);
      }
      const tmpLink = path.join(home, ".link");
      fs.rmSync(tmpLink, { force: true });
      fs.symlinkSync(target, tmpLink);
      fs.renameSync(tmpLink, entry);
      pruneVersions(home, [target, previous]);
      messages.push(`updated ${name}${describeChanges(pending)}`);
    } catch (err) {
      messages.push(`couldn't switch ${name} to its update: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return messages;
}

/** Keep the current and the previous version; drop older ones. */
function pruneVersions(home: string, keep: (string | null)[]): void {
  const kept = new Set(keep.filter((k): k is string => !!k).map((k) => path.resolve(k)));
  for (const e of fs.readdirSync(home, { withFileTypes: true })) {
    // A worker of another agent-sh may be building into a .staging dir.
    if (!e.isDirectory() || e.name.endsWith(".staging")) continue;
    const full = path.join(home, e.name);
    if (kept.has(path.resolve(full))) continue;
    fs.rmSync(full, { recursive: true, force: true });
  }
}

function describeChanges(p: Pending): string {
  const parts = p.changes.map((c) => `${c.pkg} ${c.from ?? "(none)"} → ${c.to ?? "(none)"}`);
  if (p.sourceChanged) parts.push("bridge code refreshed");
  return parts.length ? `: ${parts.join(", ")}` : "";
}

function firstLine(s: string): string {
  const line = s.trim().split("\n").find((l) => l.trim()) ?? s;
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

// ── Background worker ───────────────────────────────────────────

/**
 * From an interactive start: when updates are on, a bundled bridge is
 * installed where agent-sh may write, and the last check is a day old,
 * spawn the detached worker. Never blocks and never throws.
 */
export function maybeStartBackgroundCheck(): void {
  try {
    if (!autoUpdatePolicy().enabled) return;
    if (Date.now() - lastCheck() < CHECK_INTERVAL_MS) return;
    const any = bundledBridges().some((b) => {
      const kind = inspectInstall(b.name).kind;
      return kind === "plain" || kind === "versioned";
    });
    if (!any) return;
    fs.mkdirSync(BRIDGES_DIR, { recursive: true });
    const log = fs.openSync(LOG_FILE, "a");
    const child = spawn(process.execPath, [WORKER], {
      detached: true,
      stdio: ["ignore", log, log],
      env: process.env,
    });
    child.unref();
    fs.closeSync(log);
  } catch { /* updates are best-effort; startup goes on */ }
}

// ── npm-backed IO ───────────────────────────────────────────────

function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c.toString(); });
    child.stderr.on("data", (c) => { err += c.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} ${args.join(" ")} failed (exit ${code}): ${(err || out).trim().split("\n").slice(-5).join("\n")}`));
    });
  });
}

/** Imports each SDK package from inside the built tree and checks the
 *  names index.ts imports from it. Same check nix/update-bridges.sh runs
 *  on Nix builds. */
const EXPORT_CHECK = `
import { readFileSync } from "node:fs";
const src = readFileSync("index.ts", "utf8");
const re = /import\\s*\\{([^}]*)\\}\\s*from\\s*"([^"]+)"/g;
const pkgs = process.argv.slice(1);
const missing = [];
for (const [, names, pkg] of src.matchAll(re)) {
  if (!pkgs.includes(pkg)) continue;
  const wanted = names.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "))
    .map((s) => s.split(/\\s+as\\s+/)[0]);
  const mod = await import(pkg);
  for (const n of wanted) if (!(n in mod)) missing.push(pkg + ": " + n);
}
if (missing.length) { console.error("missing exports: " + missing.join(", ")); process.exit(1); }
`;

export function npmIO(): UpdaterIO {
  return {
    latestVersion: async (pkg) => (await run("npm", ["view", pkg, "version"])).trim(),
    npmInstall: async (dir, specs) => {
      await run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", ...specs], dir);
    },
    checkExports: async (dir, pkgs) => {
      await run(process.execPath, ["--input-type=module", "-e", EXPORT_CHECK, ...pkgs], dir);
    },
  };
}

// ── `agent-sh update` ───────────────────────────────────────────

export async function runUpdate(args: string[]): Promise<void> {
  const only = args.find((a) => !a.startsWith("-"));
  if (only && !bundledBridges().some((b) => b.name === only)) {
    console.error(`agent-sh update: ${only} is not a bundled bridge (${bundledBridges().map((b) => b.name).join(", ")})`);
    process.exitCode = 1;
    return;
  }
  const results = await runBridgeUpdateCheck({ force: true, only });
  if (results === null) {
    console.error("agent-sh update: an update is already running; try again in a minute.");
    process.exitCode = 1;
    return;
  }
  let failed = false;
  for (const r of results) {
    switch (r.status) {
      case "not-installed": break;
      case "managed": console.log(`${r.name}: ${r.reason}; skipped`); break;
      case "up-to-date": console.log(`${r.name}: up to date`); break;
      case "staged": break;
      case "failed": console.error(`${r.name}: update failed: ${r.message}`); failed = true; break;
    }
  }
  for (const msg of applyPendingBridgeUpdates()) console.log(msg);
  if (results.some((r) => r.status === "staged")) {
    console.log("Running agent-sh sessions keep their version; new ones start with the update.");
  }
  if (!results.some((r) => r.status !== "not-installed")) console.log("No bundled bridge is installed.");
  const policy = autoUpdatePolicy();
  if (!policy.enabled) console.log(`(Background updates are off: ${policy.reason}.)`);
  if (failed) process.exitCode = 1;
}
