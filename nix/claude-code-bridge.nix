{
  lib,
  buildNpmPackage,
  nodejs_22,
  src,
}:

# Prebuilt claude-code-bridge extension for agent-sh: sources + npm-resolved
# node_modules in one store path, loadable read-only from
# ~/.agent-sh/extensions (same layout as nix/pi-bridge.nix).
#
# The Agent SDK ships the Claude Code CLI as eight per-platform optional
# packages (~220 MB each). They are left out: their entries are stripped
# from the STANDALONE package-lock.json and npm runs with --omit=optional,
# so the bridge falls back to `claude` on PATH (or settings
# "claude-code": { "executable": ... }). nix/update-bridges.sh moves the
# lock to the newest Agent SDK release, strips those entries, rewrites
# npmDepsHash below and test-builds the result.
buildNpmPackage {
  pname = "agent-sh-claude-code-bridge";
  version =
    (builtins.fromJSON (builtins.readFile (src + "/examples/extensions/claude-code-bridge/package.json"))).version;

  src = src + "/examples/extensions/claude-code-bridge";

  # Computed from the standalone package-lock.json; nix/update-bridges.sh
  # rewrites it (nix build reports the expected hash on mismatch).
  npmDepsHash = "sha256-h9CAlGiPs4P09Ma6KAVuT8YCssvSeR5qL0bhwGMi5mg=";

  nodejs = nodejs_22;

  npmFlags = [
    "--omit=optional"
    "--ignore-scripts"
  ];

  # package.json has no build script — just resolve deps.
  dontNpmBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -r package.json package-lock.json index.ts README.md node_modules $out/
    runHook postInstall
  '';

  meta = with lib; {
    description = "Claude Code backend for agent-sh (prebuilt extension tree; uses `claude` from PATH)";
    license = licenses.mit;
    platforms = platforms.unix;
  };
}
