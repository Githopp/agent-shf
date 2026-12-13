{
  lib,
  stdenvNoCC,
  src,
}:

# Prebuilt pi-bridge extension for agent-sh (same layout as
# nix/acp-bridge.nix): one store path, loadable read-only from
# ~/.agent-sh/extensions. The bridge has no npm dependencies — it runs the
# `pi` on PATH (or pi.executable in settings), e.g. a pi from the system —
# so this is a plain copy and nix/update-bridges.sh has nothing to move for
# it.
stdenvNoCC.mkDerivation {
  pname = "agent-sh-pi-bridge";
  version =
    (builtins.fromJSON (builtins.readFile (src + "/examples/extensions/pi-bridge/package.json"))).version;

  src = src + "/examples/extensions/pi-bridge";

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    # The tree agent-sh loads: package.json ("type": "module") + index.ts
    # resolved by tsx at load, rpc-extension.js for pi run in agent-sh's
    # jail. Read-only store modes are fine — the loader never writes inside
    # an extension.
    mkdir -p $out
    cp package.json index.ts rpc-extension.js README.md $out/
    runHook postInstall
  '';

  meta = with lib; {
    description = "pi coding agent backend for agent-sh (prebuilt extension tree)";
    license = licenses.mit;
    platforms = platforms.unix;
  };
}
