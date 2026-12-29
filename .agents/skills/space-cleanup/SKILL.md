---
name: space-cleanup
description: Free disk space safely by removing only regenerable, git-ignored caches and build output, then continue working. Run without asking on ENOSPC.
---

# Space Cleanup

Free space by removing only what a command can rebuild, never people's work.
Measure first, remove the cheapest tier that frees enough, and report real
volume free space (`Free: before -> after`), not estimates.

## Low or full disk during other work

A full disk is a step to handle, not a reason to stop. Run without asking, then
continue the task:

```sh
agent-tool space --ensure 20 --apply
```

It exits 0 immediately when 20 GiB is free; otherwise it cleans caches and build
output (linked worktrees → current repo → 8h-idle siblings → developer caches),
never touching dependencies, source, or busy checkouts. Run it proactively
before heavy builds or suites (and inside long scripts:
`agent-tool space --ensure 20 --apply || exit 75`), and give subagents the same
exception.

- **If `--ensure` exits 1**: run it from a matrix workspace on this machine (e.g.
  `../matrix`) to cover all managed repos' idle clones, then inspect
  `agent-tool space --siblings --builds --deps` (apply `--deps` only in your own
  finished worktrees). Continue low-space work (reviews, CI, edits) and retry
  before the next build.
- **At zero bytes free (commands fail to start)**: overwrite a large log or
  output file you created with a one-line file via the file-writing tool, then
  retry; if still full, retry on a timer rather than waiting for the user.
- **After ENOSPC recovery**: check `git status` and `git diff` for truncated
  writes or interrupted restore scripts, then rerun failed checks.

## Targeted or requested cleanup

Use the repository's or workspace's pinned `agent-tool space` (see
`agent-tool space --help` for tier flags: default caches, `--builds`, `--deps`,
`--machine`, `--siblings`, `--min-age <dur>`, `--include-busy`, `--json`). All
forms dry-run until `--apply`.

1. Check free space (`df -h .` or `df -h /System/Volumes/Data` on macOS; matrix
   sweeps want 50 GiB free).
2. Preview with `agent-tool space --builds --deps --machine`, then apply only
   the cheapest tiers needed (`--siblings --builds --min-age 8h --apply` works
   well for scheduled cleanups). Note APFS clones and Time Machine snapshots can
   make reclaimed space smaller than listed sizes.
3. After `--deps`, reinstall dependencies in any repo you use next (bootstrap
   with pinned `bun install --frozen-lockfile` if `node_modules` held
   `agent-tool`).
4. Report before/after free space, tiers applied, skipped busy repos, and
   `--machine` `review` items (Docker, Gradle, simulators, DeviceSupport,
   Playwright browsers, Time Machine snapshots) for the user to decide.

## Rules

- Never run `git clean` (`-X` included) or `rm -rf` on an untracked/ignored tree.
- Never delete `.env*`, `.secrets`, `.wrangler/state`, local databases,
  `../matrix-secrets`, `~/.cargo/bin`, Cargo credentials, clones, worktrees,
  branches, stashes, simulators, or iOS DeviceSupport.
- Never touch a repository another process is working in unless `--include-busy`
  is explicitly verified against your own finished processes (and never force
  `--machine` caches while installs, Xcode, or Cargo/rust-analyzer are running).
- In a matrix workspace, cleaning ignored output changes no Git state and needs
  no sweep ledger.
