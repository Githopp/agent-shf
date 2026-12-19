# Resume: pick up an earlier conversation from a key

## Goal
In an open mode, typing the mode's sign again on the empty input (e.g. `?` then `?`) opens a list of
that key's earlier conversations in this folder, newest first: when, backend/model, first prompt.
↑/↓ to move, type to filter, ⏎ resumes it in this mode, Esc closes the list. The resumed
conversation continues on the backend it was held by.

## What exists
- List UI: the Esc rewind list in `src/shell/input-handler.ts` (`openRewindMenu`, `rewindPoints()` /
  `rewind(id)` on `InputModeConfig`) — resume adds `sessions()` / `resume(id)` the same way.
- ash: `agent:restore(snapshot)` and `conversation:replace-messages` in `src/agent/agent-loop.ts`;
  `SessionStore` (`src/agent/session-store.ts`) is written but not used by the shell; the `ashi`
  example has per-session files and `/resume` (`examples/extensions/ashi/src/multi-session-store.ts`,
  `session-commands.ts`) to borrow from.
- claude-code bridge: keeps `sessionId`, sends `resume` (and `resumeSessionAt`/`forkSession`);
  the SDK has `listSessions()` / `getSessionInfo()`.
- pi bridge: pi's `SessionManager.list(cwd)` and the runtime's `switchSession()`.
- opencode bridge: `client.session.list({directory})`; set the bridge's `sessionId`.
- ACP bridge (Vibe): `session/load` when the agent advertises `loadSession` (already used to carry a
  session into the jail); listing only if the agent offers `session/list`.

## Steps
1. Contract: `backend:sessions(cwd) → [{id, title, updatedAt, model?}]` and
   `backend:resume(id)` handlers; a backend without them shows "no earlier conversations here".
2. ash: save each key's conversation as a session file under `~/.agent-sh/sessions/<cwd-hash>/`
   (SessionStore), list and restore through `agent:restore`.
3. Bridges: claude-code (`listSessions` filtered to cwd, then `resume`), pi (`SessionManager.list`,
   `switchSession`), opencode (`session.list`, swap `sessionId`), ACP (agent-sh keeps a small index
   of sessions it created per cwd → `session/load`; `session/list` when offered).
4. Input: sign typed again on an empty, just-opened mode → list (`input-handler.ts`), ⏎ →
   `resume(id)` then the mode stays open with the resumed conversation's last answer shown.
5. Per key, not global: the list shows only conversations started from this key (store the key with
   the session; for bridges keep an agent-sh index `key → session ids`).
6. Jail: resuming on j keeps the jail rules (the claude-code/pi/ACP jail harness already carries a
   session into the jail; reuse that path).

## Open questions
- Show the whole old conversation on resume, or only its last answer?
- `?` (terminal-only) conversations are short: list them too, or only rw/r/j?
- How far back: all, or the last N per key and folder?

## Verification
- Unit tests per backend with fake session lists; a pty test in fish: `?`, `?`, ↓, ⏎ resumes.
