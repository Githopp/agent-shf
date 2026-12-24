import * as fs from "node:fs";
import * as path from "node:path";

/** Where shells live besides PATH; the last one is NixOS, which has no /bin/bash. */
const SHELL_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/run/current-system/sw/bin"];

/** The path of an installed shell (`bash`, `zsh`, `fish`), or null: skip the test then. */
export function findShell(name: string): string | null {
  const onPath = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of [...SHELL_DIRS, ...onPath]) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch { /* try next */ }
  }
  return null;
}
