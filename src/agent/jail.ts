/**
 * Jailed runs (agent mode option `jail`): the agent may change files in one
 * project folder and nowhere else.
 *
 * - Shell commands run under bubblewrap: the whole filesystem read-only, the
 *   project read-write, a private /tmp, the network on. The nix daemon stays
 *   reachable and nix's own cache is kept, so `nix run nixpkgs#<tool>` and
 *   `nix shell` give the agent any tool without installing anything.
 * - ash's file tools run in agent-sh's own process, so they are checked
 *   instead: every path they would change must resolve (symlinks followed)
 *   inside the project.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/** The project a jailed run may change: the git work tree around `cwd`, else `cwd`. */
export function jailRoot(cwd: string): string {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5_000 });
  const top = git.status === 0 ? git.stdout.trim() : "";
  return realpathOr(top || cwd);
}

/** Why `root` cannot be a jail (it holds the whole system or home), or null. */
export function jailTooBroad(root: string, home: string = os.homedir()): string | null {
  const real = realpathOr(root);
  if (real === "/") return "the jail would be the whole filesystem";
  if (real === realpathOr(home)) return "the jail would be your whole home directory";
  return null;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Where `target` really is: symlinks in its existing part are followed (a
 * link inside the project may point out of it), the rest is kept as named.
 */
export function resolveReal(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** `target` (absolute) is the jail root or inside it, after following symlinks. */
export function insideJail(target: string, root: string): boolean {
  const real = resolveReal(target);
  const base = realpathOr(root);
  return real === base || real.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/** Nix's per-user state, writable in the jail like in the owner's jail.nix
 *  setup: without its cache every `nix run` would fetch nixpkgs again. */
const NIX_STATE = [".cache/nix", ".local/share/nix", ".local/state/nix"];

/** The bubblewrap argv (after the bwrap executable) for one jailed command. */
export function bubblewrapJailArgs(
  command: string,
  cwd: string,
  root: string,
  shell: string,
  home: string = os.homedir(),
): string[] {
  const nixState = NIX_STATE.flatMap((dir) => ["--bind-try", path.join(home, dir), path.join(home, dir)]);
  return [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    // A private /tmp first; the project is bound after it, so a project
    // under /tmp stays reachable.
    "--tmpfs", "/tmp",
    "--bind", root, root,
    ...nixState,
    "--unshare-pid",
    "--die-with-parent",
    "--new-session",
    "--setenv", "SBX_SANDBOXED", "1",
    "--setenv", "SBX_SANDBOX_KIND", "jail",
    "--setenv", "TMPDIR", "/tmp",
    // Tools that cache under ~ (npm, pip) write to the private /tmp instead.
    "--setenv", "npm_config_cache", "/tmp/.npm",
    "--setenv", "PIP_CACHE_DIR", "/tmp/.pip",
    "--chdir", cwd,
    "--",
    shell, "-c", command,
  ];
}
