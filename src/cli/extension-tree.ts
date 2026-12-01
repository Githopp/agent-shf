/**
 * Paths and tree helpers shared by `agent-sh install` and the bridge updater:
 * where bundled extensions live, where installs go, and the fix-ups a copied
 * extension tree needs before `npm install` runs in it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR } from "../core/settings.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../");
export const BUNDLED_DIR = path.join(PACKAGE_ROOT, "examples/extensions");
export const EXT_DIR = path.join(CONFIG_DIR, "extensions");

export function hostAgentShVersion(): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

export function satisfies(version: string, spec: string): boolean {
  if (spec === version || spec === "*" || spec === "latest") return true;
  const [vMaj, vMin, vPatch] = version.split(/[.-]/, 3).map(Number);
  if ([vMaj, vMin, vPatch].some(Number.isNaN)) return true;
  const m = spec.match(/^([\^~]?)(\d+)\.(\d+)\.(\d+)/);
  if (!m) return true;
  const op = m[1];
  const sMaj = Number(m[2]);
  const sMin = Number(m[3]);
  const sPatch = Number(m[4]);
  if (op === "") return vMaj === sMaj && vMin === sMin && vPatch === sPatch;
  if (op === "~") return vMaj === sMaj && vMin === sMin && vPatch >= sPatch;
  // ^x.y.z: zero-major treats minor as the breaking boundary (npm rule).
  if (sMaj > 0) return vMaj === sMaj && (vMin > sMin || (vMin === sMin && vPatch >= sPatch));
  if (sMin > 0) return vMaj === 0 && vMin === sMin && vPatch >= sPatch;
  return vMaj === 0 && vMin === 0 && vPatch === sPatch;
}

/** Warn when the extension's `agent-sh` pin can't admit the host version;
 *  only rewrite when --sync-deps is set. */
export function syncAgentShVersion(target: string, syncDeps: boolean): void {
  const hostVersion = hostAgentShVersion();
  if (!hostVersion) return;
  // Prerelease hosts aren't on npm; rewriting would leave npm install unable to resolve.
  if (hostVersion.includes("-")) return;
  const pkgJson = path.join(target, "package.json");
  if (!fs.existsSync(pkgJson)) return;
  const raw = fs.readFileSync(pkgJson, "utf-8");
  const pkg = JSON.parse(raw) as Record<string, unknown>;
  const sections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
  const name = path.basename(target);
  let changed = false;
  let warned = false;
  for (const section of sections) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") continue;
    const d = deps as Record<string, string>;
    const current = d["agent-sh"];
    if (typeof current !== "string") continue;
    if (current.startsWith("file:")) continue;
    if (satisfies(hostVersion, current)) continue;
    if (syncDeps) {
      console.log(`agent-sh: rewriting ${name} agent-sh ${current} -> ${hostVersion}.`);
      d["agent-sh"] = hostVersion;
      changed = true;
    } else if (!warned) {
      console.warn(
        `agent-sh: ${name} pins agent-sh ${current}, which doesn't admit host ${hostVersion}. ` +
        `npm install will land an older agent-sh inside the extension and drift from the running host. ` +
        `Re-run with --sync-deps to rewrite the pin to ${hostVersion}, or update the bridge's source pin.`,
      );
      warned = true;
    }
  }
  if (changed) fs.writeFileSync(pkgJson, `${JSON.stringify(pkg, null, 2)}\n`);
}

/** Relative `file:` deps in bundled extensions (e.g. `"agent-sh": "file:../../.."`)
 *  point at the wrong location after the source is copied into ~/.agent-sh/extensions/.
 *  Resolve them against the original source dir so npm install in the target succeeds. */
export function rewriteFileDeps(target: string, sourcePath: string): void {
  const pkgJson = path.join(target, "package.json");
  if (!fs.existsSync(pkgJson)) return;
  const raw = fs.readFileSync(pkgJson, "utf-8");
  const pkg = JSON.parse(raw) as Record<string, unknown>;
  const sections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
  let changed = false;
  for (const section of sections) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps as Record<string, string>)) {
      if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
      const rel = spec.slice("file:".length);
      if (path.isAbsolute(rel)) continue;
      (deps as Record<string, string>)[name] = `file:${path.resolve(sourcePath, rel)}`;
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(pkgJson, `${JSON.stringify(pkg, null, 2)}\n`);
}


/** Copies may carry the source's modes — a store-backed bundle mount
 *  (e.g. the Nix package) is world-read-only (0444 files, 0555 dirs).
 *  cpSync preserves those, and the later steps here — package.json
 *  rewrites, npm install creating node_modules — fail with EACCES.
 *  Restore owner write access on the copied tree. */
export function makeTreeWritable(target: string): void {
  const grant = (p: string): void => {
    try { fs.chmodSync(p, fs.statSync(p).mode | fs.constants.S_IWUSR); } catch { /* source may already be writable */ }
  };
  const stats = fs.statSync(target);
  if (!stats.isDirectory()) {
    grant(target); // single-file install
    return;
  }
  const walk = (dir: string): void => {
    grant(dir);
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(path.join(dir, ent.name));
      else if (ent.isFile()) grant(path.join(dir, ent.name));
    }
  };
  walk(target);
}
