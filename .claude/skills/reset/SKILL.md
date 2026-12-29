---
name: reset
description: Return a clean checkout to its updated default branch after confirmed shipping or cleanup, and prune ephemeral worktrees or task clones.
---

# Reset

This is checkout cleanup, not a destructive Git reset. Read repository guidance
for setup and hooks, and resolve the default branch from remote metadata rather
than assuming `main`.

## Post-merge cleanup

Preview with `agent-tool repo cleanup <PR-number> <shipped-head>`, then run with
`--apply` within authorized scope. It requires a confirmed `MERGED` PR, refuses
default and `branch.exempt` branches, preserves local edits, verifies exact
local/remote feature commits and default-branch ancestry, fast-forwards the
default branch, and prunes both local and remote feature refs (even after a
squash merge or when GitHub already deleted the remote branch).

- Pass `--keep-branch` if the user asked to preserve feature refs.
- Never prune with raw `git branch -D` or `git push --delete`; honor stronger
  repository cleanup procedures when configured.
- Fork PRs require manual remote handling (refused by `repo cleanup`).
- Superseded/withdrawn branches use `agent-tool branch abandon` (see `ship-pr`),
  not `repo cleanup`.
- Read completed steps on partial failure and verify `git branch --list <branch>`
  is empty unless preserved. If another worktree holds the branch and does not
  belong to this finished task, preserve it and report remaining cleanup.

## Standing vs. ephemeral checkouts

- **Standing checkouts** (`<repo>`, numbered `<repo>2`/`<repo>3`/..., or matrix
  `checkouts/<name>`): keep them; return only that checkout to its updated
  default branch.
- **Ephemeral checkouts** created by this session for the shipped task (linked
  worktrees `<repo>-wt-*` and named non-numbered task clones `<repo>-issue<N>`,
  `<repo>-<slug>`): verify every gate and follow the removal sequence in
  [ephemeral checkout gates](references/ephemeral-checkouts.md) (including the
  linked-worktree exception that runs before `repo cleanup --apply` so Git can
  prune the ref).

## Cleanup without a merged PR

Preserve every feature ref: verify clean worktree/index, resolve the default
branch with `agent-tool repo context`, fetch it, switch, and fast-forward only.
Never discard or auto-stash edits, force-update a diverged default branch, or
infer shipping from Git ancestry after a squash merge.

## Teardown, setup, and report

1. Run `agent-tool teardown` (and `teardown --apply` for recorded processes
   started by this task); report anything that remains.
2. Run documented dependency/hook setup if required (do not assume a package
   manager). For copied hooks, check with `agent-tool hooks check` and
   `hooks install --apply` (inspect unmanaged hooks before `--adopt`).
3. Report final branch, commit, whether the local feature branch was pruned or
   preserved, any ephemeral checkouts pruned or preserved, and any unfinished
   cleanup or setup.
