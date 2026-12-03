{
  lib,
  stdenvNoCC,
  src,
}:

# Prebuilt acp-bridge extension for agent-sh (same layout as
# nix/pi-bridge.nix): one store path, loadable read-only from
# ~/.agent-sh/extensions. The bridge has no npm dependencies (it speaks
# ACP's JSON-RPC itself), so this is a plain copy and nix/update-bridges.sh
# has nothing to move. The agents it runs come from PATH or settings, e.g.
# `vibe-acp` from pkgs.mistral-vibe.
stdenvNoCC.mkDerivation {
  pname = "agent-sh-acp-bridge";
  version =
    (builtins.fromJSON (builtins.readFile (src + "/examples/extensions/acp-bridge/package.json"))).version;

  src = src + "/examples/extensions/acp-bridge";

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp package.json index.ts README.md $out/
    runHook postInstall
  '';

  meta = with lib; {
    description = "ACP agents (Mistral Vibe and others) as agent-sh backends (prebuilt extension tree)";
    license = licenses.mit;
    platforms = platforms.unix;
  };
}
