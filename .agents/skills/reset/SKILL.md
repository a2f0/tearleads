---
name: reset
description: Return a clean checkout to its updated default branch after confirmed shipping or an explicit checkout cleanup request, and prune ephemeral worktrees or task clones once shipping succeeds.
---

# Reset

This is checkout cleanup, not a destructive Git reset. Read repository guidance
for setup and hooks. Determine the default branch through the repository's
remote metadata rather than assuming main.

For post-merge cleanup, preview with
`agent-tool repo cleanup <PR-number> <shipped-head>`, then run it with `--apply`
within the authorized cleanup scope. It requires a confirmed MERGED PR, refuses
the default and `branch.exempt` branches, preserves local edits, checks exact
local/remote feature commits, verifies the merge is on the default branch, and
fast-forwards that branch. By default it prunes the
shipped local feature branch and deletes the matching remote branch if present.
Local pruning also applies after a squash merge or when GitHub already deleted
the remote branch; a missing remote is not evidence that local cleanup is done.
Pass `--keep-branch` when the user asked to preserve both feature refs.
A branch that will not ship, because its change was superseded or withdrawn,
is retired with `agent-tool branch abandon` as the ship-pr skill describes,
not with `repo cleanup`.
Read the receipt's completed steps if a later operation fails; do not claim full
cleanup from a partial result. Verify the final branch and clean worktree, and
check that `git branch --list <feature-branch>` is empty unless keeping the branch.
If the feature branch is checked out in another worktree and not preserved with
`--keep-branch`, shared cleanup reports a partial failure after updating the
default branch and leaves both feature refs in place. If that worktree does not
belong to this finished task, preserve it and report the remaining cleanup.

When the finished task used a standing checkout — the canonical `<repo>` clone,
a numbered sibling clone (`<repo>2`, `<repo>3`, ...), or `checkouts/<name>` in a
matrix workspace — keep it and return only that checkout to its updated default
branch. Ephemeral checkouts created by this session for the finished task whose
origin matches the shipped repository — linked worktrees added for it
(`<repo>-wt-*`, `<repo>-wt/<slice>`) and named, non-numbered task clones
(`<repo>-issue<N>`, `<repo>-<slug>`) — should be pruned once confirmed shipping
succeeds, unless the user asked to keep the branch or checkout.

Before removing any ephemeral checkout, verify all of these gates:

- This session created it for this task, its origin matches the shipped
  repository, and it is not a standing or numbered checkout (`<repo>`,
  `<repo>2`, `<repo>3`, ...), a clone of another repository, or
  `checkouts/<name>` inside a matrix workspace.
- It does not host the agent harness's own working directory.
- Running `agent-tool teardown` from inside that checkout (or
  `agent-tool --repo <path> teardown`) reports `unavailable` and `skipped`
  empty, `untracked` empty (aside from non-listening processes belonging to this
  session's own harness), and no `leftover` or `kept` entry whose `cwd` is
  inside that checkout (do not rely on exit 0 alone, since non-listening
  untracked processes and `--keep` servers still exit 0; note that `leftover` is
  shared across worktrees of a clone, so inspect each entry's `cwd` rather than
  running `teardown --apply` across another session's worktree).
- `git status --porcelain` is completely empty (no modified, staged, or
  untracked files), there are no linked worktrees of its own
  (`git worktree list` has only the checkout itself, for a standalone clone), no
  stashes (check only entries on its branch for a linked worktree, since
  worktrees share `refs/stash`; check the whole `git stash list` for a
  standalone clone), and no non-regenerable ignored local state
  (`git status --ignored`: real `.env*`, non-symlink `.secrets`,
  `.wrangler/state`, local databases).
- No unlanded commits remain: for a linked worktree holding the shipped branch,
  its `HEAD` equals `<shipped-head>` (for another ephemeral worktree, a
  confirmed landed or explicitly superseded commit); for a standalone clone,
  `git log --branches --tags HEAD --not --remotes` is empty or every remaining
  local commit is confirmed landed on the default branch or explicitly
  superseded in this session.

If a checkout hosts the agent harness's own working directory, keep the
directory and report it as ready to remove once the session exits; for an
ephemeral linked worktree holding the shipped branch where every other gate and
the main-checkout checks below pass, run
`git -C <path> switch --detach <shipped-head>` and then
`agent-tool --repo <main-checkout> repo cleanup <PR-number> <shipped-head> --apply`
so the feature refs still prune cleanly in the main checkout. If any other gate
fails, preserve the checkout and report why.

For an ephemeral linked worktree holding the shipped feature branch (an
exception to waiting for post-merge release and base-health verification,
because Git blocks branch deletion while a worktree holds the ref), preview
`agent-tool repo cleanup <PR-number> <shipped-head>` in the main checkout first
and confirm `agent-tool teardown` run from inside the main checkout (or
`agent-tool --repo <main-checkout> teardown`) reports empty `unavailable` and
`skipped` lists, no `untracked` processes other than non-listening processes
owned by this session's harness, and no `leftover` or `kept` entry whose `cwd`
is inside the main checkout (so fast-forwarding does not disturb another
session). Only when that preview, the main-checkout teardown check, and the
worktree gates above all pass, remove the worktree from the main checkout with
`git -C <main-checkout> worktree remove <path>` (and remove an empty container
directory such as `<repo>-wt` with `rmdir` if nothing else uses it) and then run
`agent-tool repo cleanup <PR-number> <shipped-head> --apply` there so both
feature refs prune cleanly; otherwise preserve both checkouts (or detach as
above when the harness itself runs in that worktree) and report the remaining
cleanup. Detached scratch worktrees that hold no branch work (such as baseline
or measurement checkouts) may be removed with
`git -C <main-checkout> worktree remove <path>` whenever the gates above pass,
even if shipping stopped early. For a standalone ephemeral clone or any other
ephemeral worktree holding branch work, complete `repo cleanup`, release/deploy
verification, base-health, and `teardown` first, then remove a linked worktree
with `git -C <main-checkout> worktree remove <path>` or remove a standalone
clone (and any temporary sibling runtime directory created strictly for it) from
outside it with `rm -rf -- <absolute-path>`.

Remote branch deletion uses GitHub REST after checking the live ref to avoid
pre-push hooks. The API has no atomic expected-OID delete guard; the check and
deletion retain a small concurrent-update window. Fork PRs require manual remote
handling and are refused by the shared cleanup command.
Use a repository's stronger cleanup procedure when required, including atomic
remote deletion or additional local verification; do not weaken it to use the
shared command. The same local pruning and keep-branch outcomes still apply.

For an explicit checkout cleanup without a merged PR, preserve all feature refs:
check worktree/index, resolve the default branch with `repo context`, fetch it,
switch, and update by fast-forward only. Never discard or automatically stash
edits, force a diverged default branch, or infer shipping from Git ancestry after
a squash merge.

Run `agent-tool teardown` and stop what the finished work left running
(`teardown --apply` for recorded processes); report anything that remains.
Run the repository's documented dependency/hook setup if required. When copied
hooks are configured, use `agent-tool hooks check` and `hooks install --apply`;
inspect unmanaged hooks before an explicit `--adopt`, which backs them up.
Do not assume a package manager. Report final branch, commit, whether the shipped
local branch was pruned or preserved, any ephemeral checkouts pruned or
preserved, and unfinished cleanup or setup.
