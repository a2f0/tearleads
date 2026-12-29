# Ephemeral Checkouts and Worktree Safety Gates

Standing checkouts — the canonical `<repo>` clone, numbered sibling clones
(`<repo>2`, `<repo>3`, ...), and `checkouts/<name>` inside a matrix workspace —
are never deleted; return them to their updated default branch instead.

Ephemeral checkouts created by this session for the finished task whose origin
matches the shipped repository — linked worktrees (`<repo>-wt-*`,
`<repo>-wt/<slice>`) and named, non-numbered task clones (`<repo>-issue<N>`,
`<repo>-<slug>`) — should be pruned once confirmed shipping succeeds, unless the
user asked to keep the branch or checkout.

## Safety gates

Verify every gate before removing any ephemeral checkout:

1. **Ownership & classification**: this session created it for this task, its
   origin matches the shipped repository, and it is not a standing or numbered
   checkout (`<repo>`, `<repo>2`, `<repo>3`, ...), another repo's clone, or
   `checkouts/<name>`.
2. **Not harness cwd**: it does not host the agent harness's own working
   directory.
3. **Teardown clean**: `agent-tool teardown` (or `agent-tool --repo <path>
   teardown`) reports empty `unavailable` and `skipped`, empty `untracked`
   (aside from non-listening processes belonging to this session's own harness),
   and no `leftover` or `kept` entry whose `cwd` is inside that checkout. (Do
   not rely on exit 0 alone; `leftover` is shared across worktrees of a clone,
   so inspect each entry's `cwd` instead of running `teardown --apply` across
   another session's worktree.)
4. **Clean tree & local state**: `git status --porcelain` is empty, no linked
   worktrees of its own (`git worktree list` lists only itself for a standalone
   clone), no stashes (check only entries on its branch for a linked worktree,
   or the full `git stash list` for a standalone clone), and no non-regenerable
   ignored local state (`git status --ignored`: real `.env*`, non-symlink
   `.secrets`, `.wrangler/state`, local databases).
5. **No unlanded commits**: for a linked worktree holding the shipped branch,
   `HEAD` equals `<shipped-head>` (for another ephemeral worktree, a confirmed
   landed or explicitly superseded commit); for a standalone clone,
   `git log --branches --tags HEAD --not --remotes` is empty or every remaining
   local commit is confirmed landed on the default branch or explicitly
   superseded in this session.

If any gate fails, preserve the checkout and report why.

## Removal procedures

- **Ephemeral linked worktree holding the shipped feature branch** (exception to
  waiting for post-merge release/base-health checks, because Git blocks branch
  deletion while a worktree holds the ref):
  1. Preview `agent-tool repo cleanup <PR-number> <shipped-head>` in the main
     checkout and confirm `agent-tool --repo <main-checkout> teardown` reports
     empty `unavailable`/`skipped`, no `untracked` except this session's
     non-listening harness processes, and no `leftover`/`kept` with `cwd` inside
     the main checkout.
  2. If the worktree hosts the harness's own cwd and every other gate plus step
     1 pass, detach with `git -C <path> switch --detach <shipped-head>`, run
     `agent-tool --repo <main-checkout> repo cleanup <PR-number> <shipped-head> --apply`,
     and report `<path>` ready to remove once the session exits.
  3. Otherwise, once step 1 and all gates pass, run
     `git -C <main-checkout> worktree remove <path>` (and `rmdir` an empty
     container such as `<repo>-wt` if unused), then run
     `agent-tool repo cleanup <PR-number> <shipped-head> --apply` in the main
     checkout.
- **Detached scratch worktrees** (baseline or measurement checkouts holding no
  branch work): remove with `git -C <main-checkout> worktree remove <path>` once
  all gates pass, even if shipping stopped early.
- **Standalone ephemeral clones and other ephemeral worktrees**: complete
  `repo cleanup`, release/deploy verification, `base-health`, and `teardown`
  first, then remove a linked worktree with
  `git -C <main-checkout> worktree remove <path>` or remove a standalone clone
  (and any temporary sibling runtime directory created strictly for it) from
  outside it with `rm -rf -- <absolute-path>`.
