/** The project folder a run works in: the git work tree around a folder, else
 *  the folder itself, with symlinks followed. */
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";

/** Where `dir`'s project is: its git toplevel, or `dir` outside a repository.
 *  The timeout bounds git, so a hung one leaves `dir` itself. */
export function projectRoot(dir: string, timeoutMs = 2_000): string {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", timeout: timeoutMs });
  const top = git.status === 0 ? git.stdout.trim() : "";
  return realpathOr(top || dir);
}

/** `p` with its symlinks followed; as given when it cannot be read that way. */
function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
