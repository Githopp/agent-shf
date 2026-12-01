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
# "claude-code": { "executable": ... }). Regenerate the lock after
# dependency changes with:
#   T=$(mktemp -d) && cp package.json $T/ && \
#   (cd $T && npm install --package-lock-only --no-audit --no-fund) && \
#   node -e 'const f="'$T'/package-lock.json",fs=require("fs"),l=JSON.parse(fs.readFileSync(f));
#     for (const k of Object.keys(l.packages)) if (/node_modules\/@anthropic-ai\/claude-agent-sdk-/.test(k)) delete l.packages[k];
#     fs.writeFileSync(f, JSON.stringify(l, null, 2) + "\n")' && \
#   mv $T/package-lock.json ./
buildNpmPackage {
  pname = "agent-sh-claude-code-bridge";
  version =
    (builtins.fromJSON (builtins.readFile (src + "/examples/extensions/claude-code-bridge/package.json"))).version;

  src = src + "/examples/extensions/claude-code-bridge";

  # Computed from the standalone package-lock.json; regenerate after
  # dependency changes (nix build reports the expected hash on mismatch).
  npmDepsHash = "sha256-BBKCrwAJWjTFidmuN9Ch+EgkivFLPxxUJQUq5kmSh4M=";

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
