# Working in this repository

## Commits

- Commit frequently: after each finished step (a feature part, a fix, its
  tests, its docs), not one big commit at the end. Each commit should build
  and pass the tests it touches.
- Message style: `agent: <what changed, in plain words>`, as in `git log`.
- Never push. The owner reviews and pushes.

## Testing

- `node` is only in the dev shell: `nix develop -c <command>`.
- Full suite: `nix develop -c npm test`; one file:
  `nix develop -c node --import tsx --test tests/<path>.test.ts`.
- Shell-facing behaviour (agent modes, triggers, the prompt) must also be
  checked in fish, the owner's everyday shell, not only in bash.
