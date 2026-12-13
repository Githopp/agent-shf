{
  lib,
  stdenvNoCC,
  src,
}:

# Prebuilt claude-code-bridge extension for agent-sh (same layout as
# nix/pi-bridge.nix and nix/acp-bridge.nix): one store path, loadable
# read-only from ~/.agent-sh/extensions. The bridge has no npm dependencies —
# it runs the `claude` on PATH (or claude-code.executable in settings), e.g.
# `pkgs.claude-code` from the system — so this is a plain copy, and a new
# Claude Code comes with the system's own update.
stdenvNoCC.mkDerivation {
  pname = "agent-sh-claude-code-bridge";
  version =
    (builtins.fromJSON (builtins.readFile (src + "/examples/extensions/claude-code-bridge/package.json"))).version;

  src = src + "/examples/extensions/claude-code-bridge";

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    # The tree agent-sh loads: package.json ("type": "module") + index.ts
    # resolved by tsx at load, suggest-command-mcp.js (the MCP server claude
    # starts for suggest_command) and restrict-hook.js (the read-only and
    # terminal-only runs' PreToolUse hook). Read-only store modes are fine —
    # the loader never writes inside an extension.
    mkdir -p $out
    cp package.json index.ts suggest-command-mcp.js restrict-hook.js README.md $out/
    runHook postInstall
  '';

  meta = with lib; {
    description = "Claude Code backend for agent-sh (prebuilt extension tree; runs `claude` from PATH)";
    license = licenses.mit;
    platforms = platforms.unix;
  };
}
