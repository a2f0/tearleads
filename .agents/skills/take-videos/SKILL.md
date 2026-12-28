---
name: take-videos
description: Capture a repository's marketing or demo videos once into the shared matrix-artifacts store, so every clone sees the newest captures and assembled MP4s, and check capture provenance. Use when asked to take, refresh, link, or check videos, or when adding shared video capture to a repository.
---

# Take Videos

Videos are captured once, in any clone, into the shared store's
`matrix-artifacts/<project>/videos`, beside the matrix workspace (or beside the
clone outside one). Every clone of the repository links its gitignored
`.videos` there, so reviewers, deploys, and other clones can open the newest
rendered videos and captions without recapturing.

## Run it

`agent-tool videos status|link|capture` does the work; run the repository's
pinned agent-tool (`bun run agent-tool videos ...` or
`node_modules/.bin/agent-tool videos ...`). `link` and `capture` are dry runs
until `--apply`; `--json` gives agents the report.

- From any clone: `agent-tool videos <command>` covers that repository.
- From a matrix workspace: `agent-tool videos <command> [checkout...]`; with no
  names it covers every checkout that captures videos.
- If the checkout's pinned agent-tool predates these commands, run the
  workspace's pinned `agent-tool` or update the repository's
  `@a2f0/agent-tool` pin first rather than running an unpinned `@latest`
  package.

| Command | Does |
| --- | --- |
| `status [repo...] [--all]` | Link state of each clone and its newest capture relative to HEAD |
| `link [repo...] [--all] [--apply] [--supersede]` | Point `.videos` at the store; moves an existing capture into an empty store, or with `--supersede` to `<project>/superseded/videos-.../` |
| `capture [repo] [--apply] [--allow-dirty] [-- args...]` | Once its checks pass, link every video-capturing clone of the store's projects that has no `.videos`, then run the repository's `videos` package script under `.videos.capture.lock` and record `capture.json` |

`--all` selects every clone on this machine that captures videos into a
project the store already holds, beside the store or in a matrix workspace's
checkouts, worktrees included: `link --all --apply` links them all in one run.

`MATRIX_ARTIFACTS_DIR` overrides the store location, and `--project <name>`
names the namespace of a repository without a GitHub origin. `status` exits 1
while a selected clone is not linked, `link` while one is blocked, and an
applied `capture` when it did not finish `complete`; each exits 2 when it
cannot run at all.

## Procedure

1. `status` first. If the clone is not `linked`, run `link`, then
   `link --apply`; `capture` links a clone with no `.videos` itself, and
   `status --all` or `link --all` covers every clone on this machine. A
   `blocked` result names what a person must decide (two different captures:
   compare their dates and commits, and if the store's is newer rerun with
   `--supersede`; a link pointing elsewhere; or a `.videos/` ignore pattern
   that needs its trailing slash removed in a PR).
2. Decide whether to capture. If the newest capture is `complete`, `merged`,
   and no recorded flow or script changed since its commit, reuse it: that is
   the point of the store. Recapture after UI, seed data, storyboard, or
   capture-code changes, after a `failed` capture, or when asked.
3. Commit first: capture refuses a dirty tree, because the shared store would
   publish uncommitted work. `--allow-dirty` is for a local-only look: it marks
   the capture `dirty`, so recapture from a commit before sharing or deploying.
4. Read the repository's video capture docs for prerequisites (Playwright
   browsers, `ffmpeg` on `PATH`, seeded datasets, mise-pinned tools). Ensure
   disk space before heavy captures.
5. Run `capture` as a dry run, then with `--apply` through output capture
   (`agent-tool run --label videos -- agent-tool videos capture --apply`, with
   the repository's pinned agent-tool for both). Captures take minutes; do not
   start a second one for the same project (`.videos.capture.lock` refuses it).
6. Verify the result, not just the exit code: `status` shows `complete` at your
   commit, each expected cut directory holds its assembled `.mp4`, `poster.png`,
   `timeline.json`, and caption tracks (`.srt` / `.vtt`), and spot-check the
   poster frames and rendered clips.
7. Report the capture's commit, whether it was partial (`args`), the output
   paths in `.videos/` and the shared store, and which clones see it.

## Rules

- Never run a repository's `videos` package script directly for a shared
  capture; `.videos.capture.lock` and `capture.json` keep clones from
  overwriting each other or leaving partial output without provenance.
- Never commit rendered videos, copy them into a repository, or delete the
  store. Never remove `.videos` itself; capture code writes inside it.
- Builds and deploys never capture.

## Adding capture to a repository

Follow [adding capture to a repository](references/adding-capture.md): the root
`videos` script, `.gitignore` entry without a trailing slash, `VIDEO_OUTPUT_DIR`
handling, shared-store guard, and Playwright plus `ffmpeg` assembly pattern. In
a matrix workspace, its audit checks the contract with
`bun run audit --rule videos-store`.

## Ownership

agent-tool (`a2f0/agent-tool`) owns this skill at `skills/take-videos/` and the
commands at `src/screenshots/store/`, with their tests beside them;
`agent-tool skills install --apply` installs it in each adopting repository.
The store's layout and record are described in its `docs/videos.md`. Change
them there, never in an installed copy.
