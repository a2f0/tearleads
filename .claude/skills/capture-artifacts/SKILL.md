---
name: capture-artifacts
description: Capture app screenshots or marketing videos once into the shared matrix-artifacts store and verify provenance before deploys.
---

# Capture Artifacts

Screenshots and marketing videos are captured once, in any clone, into the shared
`matrix-artifacts/<project>/{screenshots,videos}` store beside the matrix
workspace (or beside the clone outside one). Every clone links its gitignored
`.screenshots` and `.videos` there so builds, deploys, and reviewers reuse the
same newest captures without recapturing. Brand images are separate: they render
from `assets/brand/*.svg` via `agent-tool images build`.

## Run it

Use the repository's pinned `agent-tool` (or the workspace's pinned one if the
checkout predates the command; never an unpinned `@latest`):

- `agent-tool <screenshots|videos> status [repo...] [--all] [--json]` — link state
  and newest capture relative to `HEAD` (exits 1 while any selected clone is unlinked).
- `agent-tool <screenshots|videos> link [repo...] [--all] [--apply] [--supersede] [--json]` —
  dry run until `--apply`; moves an existing local capture into an empty store, or
  with `--supersede` to `<project>/superseded/`.
- `agent-tool <screenshots|videos> capture [repo] [--apply] [--allow-dirty] [--json] [-- args...]` —
  dry run until `--apply`; auto-links clones with no `.screenshots`/`.videos`, runs
  the root `screenshots` or `videos` package script under the project lock
  (`.capture.lock` or `.videos.capture.lock`), and writes `capture.json` (exits 1
  unless `complete`).

With no names, commands cover the current repository (or, from a matrix workspace,
every checkout that captures that artifact). `--all` selects every capturing clone
on this machine whose namespace the store already holds. `MATRIX_ARTIFACTS_DIR`
overrides the store location; `--project <name>` names a repository without a
GitHub origin.

## Procedure

1. Run `status` first. If not `linked`, preview `link` and apply `link --apply`
   (use `--all` to link sibling clones/worktrees). Resolve any `blocked` result
   explicitly: compare dates/commits before `--supersede`, fix a link pointing
   elsewhere, or remove a trailing slash from `.screenshots/` or `.videos/` in
   `.gitignore`.
2. Decide whether to capture. Reuse a `complete`, `merged` capture when neither
   UI, seed data, storyboards, nor capture code changed since its commit.
   Recapture after relevant changes, after a `failed` capture, or when asked.
3. Commit first: `capture` refuses a dirty tree so uncommitted work is never
   published. `--allow-dirty` is local inspection only (marks `dirty: true`, which
   builds refuse).
4. Check repository capture docs for prerequisites (simulators, Maestro, Playwright
   browsers, `ffmpeg`, seed data, mise pins) and ensure disk space before heavy
   runs. Maestro's driver uses port 7001 machine-wide: check for a running
   `maestro` process first and boot/name your own simulator or emulator.
5. Dry-run `capture`, then run `--apply` through `agent-tool run --label
   <screenshots|videos> -- <pinned-agent-tool> <screenshots|videos> capture
   --apply`. Captures take minutes; never start a second capture for the same
   project (the lock refuses it).
6. Verify beyond exit 0: confirm `status` reports `complete` at your commit and
   spot-check outputs (for screenshots: light/dark, layouts, dimensions; for
   videos: each cut's `.mp4`, `poster.png`, `timeline.json`, `.srt`/`.vtt`).
7. Report the capture commit, any partial `args`, output paths, and which clones
   see it. Before a deploy, quote `status` for the deploying clone.

## Rules

- Never run a repository's `screenshots` or `videos` package script directly for a
  shared capture; the lockfile and `capture.json` prevent concurrent or unprovenanced
  output.
- Never commit screenshots or videos, copy them into a repo, or delete the store.
  Never remove `.screenshots` or `.videos` symlinks; capture code clears files
  inside them and leaves `capture.json` intact.
- Builds and deploys never capture. `agent-tool screenshots build` reads
  `.screenshots/capture.json` before and after copying and refuses `running`,
  `failed`, `incomplete`, `dirty`, or changed records.

## Adding capture to a repository

- Screenshots contract, layouts, Playwright/Maestro patterns, deploy guard, and
  gallery: [adding screenshots](references/adding-screenshots.md) (`bun run audit --rule screenshots-store`).
- Videos contract, cut layout, and Playwright + `ffmpeg` assembly:
  [adding videos](references/adding-videos.md) (`bun run audit --rule videos-store`).
