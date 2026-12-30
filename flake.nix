{
  description = "agent-sh — a composable agent runtime";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  # The agent tools of the factory; no `follows`, so they keep the factory's
  # inputs and the same store paths as the factory.
  inputs.factory.url = "git+file:///home/one/projects/factory?ref=HEAD";

  outputs =
    inputs@{ self, nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        rec {
          agent-sh = pkgs.callPackage ./nix/agent-sh.nix { src = self; };
          pi-bridge = pkgs.callPackage ./nix/pi-bridge.nix { src = self; };
          claude-code-bridge = pkgs.callPackage ./nix/claude-code-bridge.nix { src = self; };
          acp-bridge = pkgs.callPackage ./nix/acp-bridge.nix { src = self; };
          default = agent-sh;
        }
      );

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.agent-sh}/bin/agent-sh";
        };
      });

      overlays.default = final: _prev: {
        agent-sh = self.packages.${final.system}.agent-sh;
      };

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.ripgrep
            ]
            ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              pkgs.bubblewrap
              pkgs.passt
              pkgs.iproute2
            ]
            # The factory publishes its packages for x86_64-linux only.
            ++ pkgs.lib.optionals (system == "x86_64-linux") [
              inputs.factory.packages.${system}.factory-ws
              inputs.factory.packages.${system}.factory-lab
            ];
            shellHook = ''
              echo "agent-sh dev shell — node $(node --version), rg $(rg --version | head -1)"
            '';
          };
        }
      );
    };
}
