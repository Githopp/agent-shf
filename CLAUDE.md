# Working in this repository

## Commits

- Commit frequently: after each finished step (a feature part, a fix, its
  tests, its docs), not one big commit at the end. Each commit should build
  and pass the tests it touches.
- Message style: `agent: <what changed, in plain words>`, as in `git log`.
- The repository is colocated with jj, so Git's HEAD is always detached and
  `main` does not follow new commits. After committing, move it to the
  newest commit with Git: `git branch -f main HEAD`. jj takes it up as its
  `main` bookmark. Do not run jj for this: a jj command between Git commits
  leaves a stray copy of the working change. The owner then pushes with
  `jj git push`.
- Never push. The owner reviews and pushes.

## Testing

- `node` is only in the dev shell: `nix develop -c <command>`.
- Full suite: `nix develop -c npm test`; one file:
  `nix develop -c node --import tsx --test tests/<path>.test.ts`.
- Shell-facing behaviour (agent modes, triggers, the prompt) must also be
  checked in fish, the owner's everyday shell, not only in bash.
