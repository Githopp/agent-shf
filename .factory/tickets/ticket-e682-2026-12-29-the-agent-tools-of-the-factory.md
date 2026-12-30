---
ticket: ticket-e682-2026-12-29-the-agent-tools-of-the-factory
title: The Agent Tools of the Factory
state: review
created_at: 2026-12-29T18:16:38Z
proposed_by: The factory
session: 3d956d6d-2f78-4a4b-a263-d11f963bd0b7
session_of: pi
heard: 2
worked: true
files: 2
---

## Note

The factory has agent tools of its own now: `factory-ws` (an agent in its own jj workspace and jail) and `factory-lab` (a
NixOS VM for agents). A project takes them from the input `factory` of its `flake.nix`, and gets new ones with each `nix
flake update factory`. The factory wrote this ticket once for this project, because its `flake.nix` has no such input.

What changes:

1. `flake.nix` gets the input, without `follows`, so the tools are the same store paths as those of the factory:

   ```nix
   factory.url = "git+file:///home/one/projects/factory?ref=HEAD";
   ```

2. The devshell gets the two tools, before the commands of the system on the `PATH`:

   ```nix
   inputs.factory.packages.${system}.factory-ws
   inputs.factory.packages.${system}.factory-lab
   ```

3. A folder `agent-tools/` goes, with its import in `flake.nix` and the inputs that only it used, often `jail-nix`,
   `llm-agents`, `pi` and `microvm`.
4. `AGENTS.md` and the other rules for agents name `factory-ws` instead of `agent-ws`, and `factory-lab` instead of
   `lab`. The commands stay the same, except `agent-ws land <name>`: that is `factory ship <name>` now.

The jail of the agent does not show the folder of the factory, so it can not lock the new input: leave `flake.lock` as it
is. The last message tells the owner to run `nix flake lock` in the project after Ship.

## Plan

## Goal

The agent-sh devshell gets `factory-ws` (an agent in its own jj workspace and
jail) and `factory-lab` (a NixOS VM for agents) on `PATH` from a new `factory`
input in `flake.nix`. They are the factory's own store paths, so
`nix flake update factory` brings new ones. The other systems and the rest of
the flake stay as they are. `flake.lock` is not part of this change.

## Steps

1. Add the input next to `nixpkgs`, without `follows`:

   ```nix
   # The agent tools of the factory; no `follows`, so they keep the factory's
   # inputs and the same store paths as the factory.
   inputs.factory.url = "git+file:///home/one/projects/factory?ref=HEAD";
   ```

2. Let `outputs` see it: `inputs@{ self, nixpkgs, ... }:` and use
   `inputs.factory.packages.${system}`.

3. Add the tools to the default devshell after the existing entries:

   ```nix
   # The factory publishes its packages for x86_64-linux only.
   ++ pkgs.lib.optionals (system == "x86_64-linux") [
     inputs.factory.packages.${system}.factory-ws
     inputs.factory.packages.${system}.factory-lab
   ];
   ```

   `mkShell` puts them before the host's own commands, so the devshell's
   `factory-lab` wins over the system's. The guard keeps `aarch64-linux` and
   the Darwin systems evaluating.

4. Commit only `flake.nix` with a message like
   `agent: devshell takes factory-ws and factory-lab from the factory input`,
   then `git branch -f main HEAD`. Do not push, do not run jj for the bookmark
   move, and do not run `nix flake lock` in the jail.

## Not part of it

- `flake.lock`: the jail does not see `/home/one/projects/factory`, so the
  owner runs `nix flake lock` in the project after Ship and commits the lock;
  it will list the factory and its inputs. Before that, use
  `--no-write-lock-file`.
- `agent-tools/` and its inputs (`jail-nix`, `llm-agents`, `pi`, `microvm`):
  this project never had them; `flake.nix` has only `nixpkgs`.
- Renames: `CLAUDE.md`, the only agent rules here, never mentions `agent-ws`
  or `lab`, so there is nothing to rename; no new `AGENTS.md` and no other
  docs.
- No `follows` for `factory`, no nixpkgs update, no changes to packages, apps,
  overlays, CI or the project's own jail.

## Check

1. Static: `git diff --check`; `git diff --stat` shows only `flake.nix`;
   `git status --short flake.lock` is empty.
2. Before Ship, with a factory source from the store, evaluate the devshell
   without writing the lock:

   ```bash
   src=$(ls -d /nix/store/*-source | while read -r d; do
     [ -f "$d/nix/tools/factory-ws.sh" ] && echo "$d"
   done | tail -1)
   nix develop --no-write-lock-file --override-input factory "path:$src" \
     -c sh -c 'command -v factory-ws && command -v factory-lab && factory-ws help >/dev/null && factory-lab help >/dev/null'
   ```

   Both paths must be the factory's store paths. Also check that the other
   systems still evaluate:

   ```bash
   nix eval --no-write-lock-file --override-input factory "path:$src" --raw .#devShells.aarch64-linux.default.name
   nix eval --no-write-lock-file --override-input factory "path:$src" --raw .#devShells.aarch64-darwin.default.name
   ```

3. After Ship, the owner runs `nix flake lock` in the project, then:
   - `nix develop -c sh -c 'command -v factory-ws && command -v factory-lab && factory-ws help >/dev/null && factory-lab help >/dev/null'`
   - `nix develop -c npm test` (the suite is unchanged; this proves the
     devshell still works).
   - In fish: `nix develop -c fish -c 'command -v factory-ws; command -v factory-lab'`.
   - `nix eval .#devShells.aarch64-linux.default.name` still works.

## Talk

### you, 2026-12-30 01:10

and dont run the test. they take too long

### pi, 2026-12-30 01:11

The devshell now takes `factory-ws` and `factory-lab` from the new `factory` input, and the pre-Ship check resolves both to the factory's own store paths while `aarch64-linux` and `aarch64-darwin` still evaluate. `flake.lock` is untouched as planned: after Ship, run `nix flake lock` in the project, then `nix develop -c npm test` in a checkout with `node_modules` and try `factory-ws help` / `factory-lab help`. I could not run the full suite here because this workspace has no `node_modules`; the syntax and devshell checks passed.

- Proposed for agent-shf: Ignore the factory's agent workspaces in .gitignore

### pi, 2026-12-30 01:11

The change is committed and `main` is at it: the devshell takes `factory-ws` and `factory-lab` from the new `factory` input, both resolve to the factory's store paths, and `flake.lock` is untouched. After Ship, run `nix flake lock` in the project; no tests are needed for this change.

