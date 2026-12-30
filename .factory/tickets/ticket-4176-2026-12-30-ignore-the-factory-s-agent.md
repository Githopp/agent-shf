---
ticket: ticket-4176-2026-12-30-ignore-the-factory-s-agent
title: Ignore the factory's agent workspaces in .gitignore
state: proposed
created_at: 2026-12-30T00:11:48Z
proposed_by: pi
proposed_in: agent-shf
proposed_ticket: ticket-e682-2026-12-29-the-agent-tools-of-the-factory
---

## Note

The factory's `factory-ws` (now in the project's devshell) creates a jj workspace for each agent under `.ws/` at the project root. This repository ignores `.ws/` only through `.git/info/exclude`, which is not committed; in a fresh clone the workspaces show as untracked and could be committed by accident. Add `.ws/` to `.gitignore`, as the factory's project template does.

## Plan

## Talk
