# Adding video capture to a repository

Every repository that captures marketing or demo videos follows one contract,
so `agent-tool videos capture`, the shared `matrix-artifacts` store, and the
matrix audit work the same way everywhere. The capture scripts and storyboards
stay in the repository: each app owns its routes, seed data, cuts, and pacing.

## Contract

- Root `package.json` script `videos` runs the capture (and assembles ready-to-watch
  outputs such as H.264 MP4s and poster PNGs) and forwards extra arguments
  after `--` to the runner.
- Capture and assembly scripts write below `<root>/.videos/`, resolved from the
  repository root, never from the current working directory. Honor
  `VIDEO_OUTPUT_DIR` when set, defaulting to `<root>/.videos`.
- Root `.gitignore` lists `.videos` with no trailing slash, so the symlink to
  the shared store is ignored too.
- Capture code replaces files inside `.videos/<cut>/` and never removes
  `.videos` itself or `.videos/capture.json`.
- A linked `.videos` symlink refuses direct unguarded runs: the runner checks
  that `<store>/<project>/.videos.capture.lock` and `.videos/capture.json`
  record a running capture started by an ancestor process in the same checkout
  and host. Unlinked clones keep a plain local `.videos` directory and capture
  directly.
- Builds and deploys never capture.
- Document prerequisites (`ffmpeg`, browsers, seed data), cuts, and output
  layout in the repository's own docs.

## Output layout

Keep one directory per cut under `.videos/`:

```text
.videos/
  capture.json            Provenance written by agent-tool videos capture
  <cut-id>/
    raw.webm              Unedited Playwright capture
    timeline.json         Beat offsets, clipStartMs, durationMs, posterOffsetMs
    captions.srt          SubRip subtitle track aligned to trimmed cut start
    captions.vtt          WebVTT subtitle track aligned to trimmed cut start
    <cut-id>.mp4          Trimmed H.264 MP4 with soft subtitles and faststart
    poster.png            Extracted still frame at posterOffsetMs
```

## Web capture and assembly pattern

The pattern tearleads uses (`packages/app-web/playwright.videos.config.ts`,
`packages/app-web/videos/`, and `packages/app-web/scripts/assembleVideo.ts`):

- A dedicated Playwright config with its own isolated ports (`workers: 1`,
  `retries: 0`, fixed `locale` and `timezoneId`), separate from both e2e tests
  and screenshot capture so runs never contend.
- Deterministic seeded state against an in-memory or throwaway local backend,
  never staging or production.
- A storyboard module defining cut IDs, beat copy, hold durations, and poster
  beat selection, tested against the committed markdown scripts so captions and
  docs never drift apart.
- Playwright `video: { mode: "on", size }` on an explicit page created right
  before seeding; a beat recorder tracks exact `clipStartMs` so setup pre-roll
  is trimmed cleanly while live transitions between beats remain visible.
- Automatic `ffmpeg` assembly at the end of each captured cut (under the same
  store lock and `capture.json`), writing `<cut-id>.mp4` (H.264 `yuv420p` with
  `mov_text` soft subtitles and `+faststart`) and `poster.png`, while keeping a
  standalone `videos:assemble` script for `--dry-run` inspection or local
  re-encoding.
- Both a pre-script check and Playwright `globalSetup` guard shared-store
  writes so direct invocations cannot clobber another clone's provenance.
