# The factory's agent tools in the dev shell

`agent-sh` now takes `factory-ws` and `factory-lab` from the factory. A new
`factory` input in `flake.nix` points at the factory, without `follows`, so the
tools are the same store paths as the factory's own. `nix flake update factory`
brings new versions.

The tools are in the dev shell, before the commands of the system on `PATH`.
`factory-ws` starts an agent in a jj workspace of its own and in a jail;
`factory-lab` starts a NixOS VM for work that needs a whole system. Both have
`help`:

```bash
nix develop
factory-ws help
factory-lab help
```

The tools are only on `x86_64-linux`, the system the factory publishes. The
other systems keep the dev shell they had.

`flake.lock` is not part of this change, because the jail of an agent cannot see
the factory folder. After Ship, run `nix flake lock` in the project once; then
the dev shell can find the tools. The owner of the project does this.
