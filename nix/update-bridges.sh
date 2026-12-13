#!/usr/bin/env bash
# Move the Nix-built bridges to the newest upstream SDK releases.
#
#   nix/update-bridges.sh                      # every bridge with a nix/<name>.nix
#   nix/update-bridges.sh claude-code-bridge   # one of them
#
# The scheduled update-bridges workflow runs this daily and commits the
# result, so `nix flake update agent-shf` + a rebuild is all a Nix host
# needs. Run it by hand only to test an update locally.
#
# For each bridge it:
#   1. resolves the SDK packages its package.json lists under
#      "agent-sh": { "sdk": [...] } to @latest (raising the package.json
#      range) and every other dependency to the newest version its range
#      allows, in a temp dir outside the repo workspace (the lock is
#      STANDALONE);
#   2. strips what the bridge's .nix leaves out (claude-code-bridge: the
#      per-platform Claude Code CLI packages);
#   3. writes the new npmDepsHash into nix/<bridge>.nix;
#   4. builds .#<bridge> and checks the built SDK still exports every name
#      the bridge's index.ts imports from it.
#
# With UPDATE_BRIDGES_SUMMARY=<file>, one "<package> <old> -> <new>" line per
# changed SDK package is appended to that file.
#
# npm and prefetch-npm-deps come from this flake's own nixpkgs pin, the one
# buildNpmPackage uses, so the computed hash matches the build's.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

if [[ -z "${AGENT_SH_UPDATE_BRIDGES_SHELL:-}" ]]; then
  export AGENT_SH_UPDATE_BRIDGES_SHELL=1
  exec nix shell --inputs-from "$repo" nixpkgs#nodejs_22 nixpkgs#prefetch-npm-deps \
    -c bash "${BASH_SOURCE[0]}" "$@"
fi

# bridge name -> lock entries removed after resolving (regex on the lock key)
declare -A STRIP=(
  [claude-code-bridge]='node_modules/@anthropic-ai/claude-agent-sdk-'
)

sdk_packages() { # bridge dir -> SDK package names, one per line
  node -e '
    const p = require(process.argv[1] + "/package.json");
    for (const n of (p["agent-sh"] && p["agent-sh"].sdk) || []) console.log(n);
  ' "$1"
}

bridges=("$@")
if [[ ${#bridges[@]} -eq 0 ]]; then
  for f in "$repo"/nix/*-bridge.nix; do
    b=$(basename "$f" .nix)
    # A bridge without SDK packages (acp-bridge, pi-bridge) has nothing to update.
    if [[ -n "$(sdk_packages "$repo/examples/extensions/$b" 2>/dev/null)" ]]; then bridges+=("$b"); fi
  done
fi
for b in "${bridges[@]}"; do
  [[ -f "$repo/nix/$b.nix" && -n "$(sdk_packages "$repo/examples/extensions/$b" 2>/dev/null)" ]] || {
    echo "not a Nix-built bridge with an \"agent-sh\".sdk list: $b" >&2; exit 2;
  }
done

tmp_root=$(mktemp -d)
trap 'rm -rf "$tmp_root"' EXIT

locked_version() { # lock file, package name
  node -e 'const l=require(process.argv[1]);const e=l.packages["node_modules/"+process.argv[2]];console.log(e?e.version:"-")' "$1" "$2"
}

update_bridge() {
  local name=$1
  local dir="$repo/examples/extensions/$name"
  local nixfile="$repo/nix/$name.nix"
  local tmp="$tmp_root/$name"
  local pkgs
  mapfile -t pkgs < <(sdk_packages "$dir")

  echo "==> $name"
  declare -A before=()
  for p in "${pkgs[@]}"; do before[$p]=$(locked_version "$dir/package-lock.json" "$p"); done

  mkdir -p "$tmp"
  cp "$dir/package.json" "$tmp/"
  (cd "$tmp" && npm install --package-lock-only --no-audit --no-fund --loglevel=error \
    "${pkgs[@]/%/@latest}")

  if [[ -n "${STRIP[$name]:-}" ]]; then
    node -e '
      const fs = require("fs"), f = process.argv[1], re = new RegExp(process.argv[2]);
      const l = JSON.parse(fs.readFileSync(f, "utf8"));
      for (const k of Object.keys(l.packages)) if (re.test(k)) delete l.packages[k];
      fs.writeFileSync(f, JSON.stringify(l, null, 2) + "\n");
    ' "$tmp/package-lock.json" "${STRIP[$name]}"
  fi

  cp "$tmp/package.json" "$tmp/package-lock.json" "$dir/"

  local hash
  hash=$(prefetch-npm-deps "$dir/package-lock.json" 2>/dev/null | tail -n1)
  [[ $hash == sha256-* ]] || { echo "prefetch-npm-deps gave no hash for $name" >&2; exit 1; }
  sed -i -E "s|npmDepsHash = \"[^\"]*\";|npmDepsHash = \"$hash\";|" "$nixfile"

  local after
  for p in "${pkgs[@]}"; do
    after=$(locked_version "$dir/package-lock.json" "$p")
    echo "    $p ${before[$p]} -> $after"
    if [[ -n "${UPDATE_BRIDGES_SUMMARY:-}" && "${before[$p]}" != "$after" ]]; then
      echo "$p ${before[$p]} -> $after" >>"$UPDATE_BRIDGES_SUMMARY"
    fi
  done
  echo "    npmDepsHash $hash"

  # The flake source is the git tree: the edited lock and .nix are tracked,
  # so the build sees them even before they're committed.
  local out
  out=$(nix build "$repo#$name" --no-link --print-out-paths)
  echo "    built $out"

  # Each SDK the bridge imports must still provide the names it imports.
  # (src/cli/bridge-updates.ts runs the same check for npm-installed bridges.)
  (cd "$out" && node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const src = readFileSync("index.ts", "utf8");
    const re = /import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g;
    const pkgs = process.argv.slice(1);
    let missing = 0;
    for (const [, names, pkg] of src.matchAll(re)) {
      if (!pkgs.includes(pkg)) continue;
      const wanted = names.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "))
        .map((s) => s.split(/\s+as\s+/)[0]);
      const mod = await import(pkg);
      for (const n of wanted) if (!(n in mod)) { console.error(`    MISSING ${pkg}: ${n}`); missing++; }
      console.log(`    ${pkg}: ${wanted.length} imports present`);
    }
    process.exit(missing ? 1 : 0);
  ' "${pkgs[@]}")
}

for b in "${bridges[@]}"; do update_bridge "$b"; done
echo "done — review with: git -C \"$repo\" diff --stat"
