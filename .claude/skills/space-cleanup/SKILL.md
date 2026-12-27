---
name: space-cleanup
description: Free disk space safely in a repository, across a matrix workspace and its checkouts, or in this machine's developer caches, by removing only regenerable, git-ignored output, then keep working. Use without asking first when the disk is low, a command fails with ENOSPC or "No space left on device", or a heavy build is about to start, and when `bun run health` or the user asks for space; not for deleting clones, branches, or anyone's work.
---

# Space Cleanup

Free space by removing what a command can rebuild, never what a person made.
Measure first, remove the cheapest tier that frees enough, and report what
was freed from the volume's real free space, not from the estimate.

## Low or full disk during other work

A full disk is a step to handle, not a reason to stop. Run this yourself,
without asking, then continue the task:

```sh
agent-tool space --ensure 20 --apply
```

It exits 0 at once when 20 GiB is free. Otherwise it removes caches and build
output until it is, in this order: the repository's linked worktrees, the
repository itself, sibling clones idle for 8 hours, then developer caches. It
exits 1 when that was not enough. It never touches installed dependencies,
source, or a repository another process is working in.

- **No approval is needed** for this command, nor for `--builds` or
  `--machine` with `--apply`: everything they remove is rebuilt or downloaded
  again. A saved note or memory that says to wait, build less, or leave
  deleting to the user is about `rm`, `git clean`, and people's work, not
  about this command. The generated permission rules allow `space --ensure`
  spelled as above, so it does not prompt; do not replace it with a
  hand-written `rm`, which harnesses stop to ask about.
- **Run it before the disk is full**: before each heavy build or full test
  suite, and inside long scripts, after taking any lock and before each build
  round (`agent-tool space --ensure 20 --apply || exit 75`). One Rust
  `target/` can grow by tens of GiB in an evening, and at zero bytes free a
  harness may be unable to start any command.
- **Tell subagents the same.** A brief that says "delete nothing" needs this
  command as its exception, or they stop when the disk fills.
- **When it exits 1**, the space is in other repositories' clones or in ones at
  work now. Run the same command from a matrix workspace on this machine (a
  folder with `matrix.json` beside your clone, such as `../matrix`): there it
  covers every managed repository's idle clones. Then
  `agent-tool space --siblings --builds --deps` shows what is left; remove
  `node_modules` with `--deps` only in your own worktrees that are finished. Go
  on with work that needs little space (reviews, CI, edits), and run the
  command again before the next build.
- **When no command starts at all**, overwrite a large log or output file you
  created with a one-line file, using the harness's file-writing tool, and try
  again. If that does not help, keep retrying on the harness's timer or
  scheduled wakeup: other sessions free space too. Do not end the turn to wait
  for the user while any retry is possible.
- **Afterwards, check what was being written** when the disk filled: compare
  `git status` and `git diff` with what you intended, because an edit, or a
  script that changes sources and restores them, may have been cut off. Rerun
  the checks that failed; their failure says nothing about the code.

Tell the user in a sentence what was freed, in the next report. Ask only about
what this section does not cover, and keep working while you wait.

## Run it

`agent-tool space` does the work; run the repository's pinned agent-tool
(`bun run agent-tool space` or `node_modules/.bin/agent-tool space`). It is a
dry run until `--apply`.

- In a repository: `agent-tool space [path...] [flags]`. With no paths it
  covers only the repository holding the working directory; each path names
  the repository holding it.
- From a matrix workspace (`matrix.json` beside `checkouts/`):
  `agent-tool space [checkout...] [flags]`. With no names it covers the
  workspace and every checkout in `checkouts/`; names are checkout names or
  `owner/name`.
- Across sibling clones and worktrees: add `--siblings` to include matching
  clones beside the repository or workspace (matched by `origin` remote,
  `matrix.json` `repos`, and `matrix-artifacts` rename aliases), matching
  checkouts in sibling matrix workspaces, and linked Git worktrees.
- For scheduled or overnight runs (for example a nightly Hermes cron): combine
  `--siblings --builds --min-age 8h --apply` so repositories active within 8
  hours are skipped while stale build outputs under long-idle agent windows
  (no active worker children, no `--deps`) are still reclaimed.
- If the checkout's pinned agent-tool predates the command, run the
  workspace's pinned `agent-tool` or update the repository's
  `@a2f0/agent-tool` pin first rather than running an unpinned `@latest`
  package.

Caches are always included; each other flag adds its own tier independently:

| Flag | Removes | Cost to restore |
| --- | --- | --- |
| (default) | Caches: `.turbo`, `.parcel-cache`, `.eslintcache`, `.stylelintcache`, `coverage`, `.nyc_output`, test reports (`test-results`, `playwright-report`, `blob-report`), Python caches (`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`), `node_modules/.cache` and `.vite`, `.next/cache`, `.wrangler/tmp` | Next run is slower |
| `--builds` | Build output: `dist`, `build`, `out`, `.next`, `.nuxt`, `.output`, `.svelte-kit`, `.expo`, `.gradle`, `.build`, `DerivedData`, Rust `target` (root or workspace package beside `Cargo.toml`), `wasm-pack` `pkg`, `*.tsbuildinfo` | The repository's build |
| `--deps` | `node_modules`, `.venv`, CocoaPods `Pods`, `vendor/bundle` | The repository's documented install |
| `--machine` | Xcode DerivedData (not its `SourcePackages` clones), `brew cleanup`, Bun and npm caches, `pnpm store prune`, Cargo registry caches (`~/.cargo/registry/{cache,src}`, keeping `~/.cargo/bin` and credentials) | Re-downloads and rebuilds |

`--json` gives agents the same report, and the command exits 1 when a
repository could not be scanned or a removal failed, 2 when it cannot run at
all (an unknown option, or processes that cannot be listed).
`--include-busy` cleans repositories other processes are working in; use it
only after confirming those processes are your own or finished. It never
applies to `--machine` items, which always wait for running installs, Xcode
builds, and Rust/Cargo builds.

## Procedure

For a requested cleanup, or to choose the tiers yourself:

1. Check the volume: `df -h .` (on macOS, `df -h /System/Volumes/Data`). Note
   how much the task needs; matrix sweeps want 50 GiB free.
2. Run the dry run with `--builds --deps --machine` to see every tier's size,
   then choose the cheapest set of tiers that frees enough. Default caches
   alone are always fine to apply.
3. Apply with only the chosen flags plus `--apply`. Read the `Free: before ->
   after` line; APFS clones and hard links mean freed space can be far less
   than the listed sizes, and Time Machine local snapshots can hold it until
   macOS thins them.
4. After `--deps`, reinstall dependencies in each cleaned repository that will
   be used next, with its documented setup, so hooks and `status` keep
   working. Deleting `node_modules` also deletes the pinned agent-tool, so
   where setup runs `bun run agent-tool bun install`, first bootstrap with the
   repository's pinned Bun: `bun install --frozen-lockfile`.
   After `--builds`, nothing is needed: the next build regenerates output.
   Rust `target/` trees and `wasm-pack` `pkg/` directories grow to gigabytes per
   checkout across parallel clones; include `--builds` to purge them safely per
   repository, and `--machine` when `~/.cargo/registry/{cache,src}` also needs
   trimming.
5. Report the before and after free space, the tiers applied, repositories
   skipped as busy, and the `review` items from `--machine` with their sizes,
   so the user can decide about them.

## Safety rules

The command enforces these; keep them when cleaning by hand:

- Remove a repository path only when git reports it ignored, nothing under it
  is tracked (rechecked just before removal), its name is on the tier's list,
  nothing under it is a repository, `.env` file, `.secrets`, or SQLite
  database, and neither it nor any parent inside the repository is a symlink. Untracked files that are not ignored
  belong to someone: never remove them.
- Never run `git clean` (`-X` included), `rm -rf` on a whole ignored tree, or
  delete `.env*`, `.secrets`, `.wrangler/state`, local databases, or anything
  under `../matrix-secrets`.
- Skip a repository another process is working in (a dev server, a test run,
  another agent session, a live `agent-tool proc` record, or an active Git lock
  or rebase/merge). Idle shells and the session running the command do
  not count; with `--min-age <duration>` and without `--deps`, an agent harness
  running longer than `<duration>` with no active non-MCP worker children also
  counts as idle once the repository has been quiet for `<duration>`. When
  processes cannot be listed, the command stops instead of guessing.
- Never delete clones, worktrees, branches, stashes, Docker data, Gradle
  caches, simulator devices (unavailable ones included: they keep app data),
  or iOS DeviceSupport on your own: the `--machine`
  report lists the large ones as `review` for the user to decide.
- Package caches wait while an install runs, DerivedData waits for Xcode, and
  Cargo registry caches (`$CARGO_HOME` or `~/.cargo`) wait while `cargo`,
  `cargo-*`, `rustc`, `rustup`, `wasm-pack`, `clippy-driver`, `rust-analyzer`,
  `sccache`, or `bacon` run (close editors running `rust-analyzer` before
  cleaning Cargo caches). Never remove `~/.cargo/bin` or Cargo credentials.
- In a matrix workspace, cleaning ignored output does not change any
  checkout's git state, so it is not a sweep and needs no ledger; a checkout's
  `status` need not be `ready`.

## Ownership

agent-tool (`a2f0/agent-tool`) owns this skill at `skills/space-cleanup/` and
the command at `src/space/`, with its tests beside it; `agent-tool skills
install --apply` installs it in each adopting repository. Change it there,
never in an installed copy.
