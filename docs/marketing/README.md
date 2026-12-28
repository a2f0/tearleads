# Marketing Video Production

This folder holds timecoded marketing video scripts and production notes for
Tearleads. Every claim stays anchored to implemented product behavior,
[the security guarantees](../security-guarantees.md),
[`pricing.ts`](../../packages/website/src/pricing.ts), and
[`structuredData.ts`](../../packages/website/src/structuredData.ts).

## Positioning guardrails

- **No account setup to start:** Tearleads creates identity keys on the device
  and asks for a display name; there is no email or password sign-up. Paid web
  checkout asks only for a billing email.
- **Plain confidentiality boundary:** Document and file contents, folder names,
  organization names, and custom group names are encrypted end-to-end before
  sync. Structural metadata (IDs, folder topology, roster lifecycle rows,
  ciphertext sizes, IP addresses) remains visible to the service; do not call
  Tearleads "zero-knowledge metadata".
- **Accurate platforms and pricing:** Name only publicly listed platforms
  (`macOS`, `Linux`, and `Web` in
  [`structuredData.ts`](../../packages/website/src/structuredData.ts)) until
  mobile store listings are live. Quote plan prices directly from
  [`billing.ts`](../../packages/validators/src/billing.ts): free on your device,
  Solo sync from `$5/month`, Team sync and sharing from `$10/month` (5 members)
  or `$20/month` (10 members), starting with a 7-day free sync trial.

## Cuts

| Cut | Duration | Audience | Script | Capture |
| --- | --- | --- | --- | --- |
| `hero-45s` | ~45s | General visitors on `tearleads.com` | [Hero overview](video-scripts.md#cut-1-hero-overview-45s) | Automated Playwright (`videos/capture.spec.ts`) |
| `walkthrough-90s` | ~90s | Households and small teams evaluating sharing | [Shared workspace walkthrough](video-scripts.md#cut-2-shared-workspace-and-authorship-walkthrough-90s) | Automated Playwright (`videos/capture.spec.ts`) |
| `security-75s` | ~75s | Privacy-conscious engineers and security reviewers | [Security and verification](video-scripts.md#cut-3-security-and-verification-technical-cut-75s) | Diagram motion graphics + app footage |

## Shared store capture and assembly

The Playwright video suite reuses the Continuity dataset seeded by
[`seed.setup.ts`](../../packages/app-web/screenshots/seed.setup.ts) against an
isolated in-memory API, captures desktop windowed footage into the gitignored
`.videos` store symlink (pointing to `../matrix-artifacts/tearleads/videos`
when linked across clones), emits beat-synced `.srt` and `.vtt` caption tracks
alongside `timeline.json`, and runs `ffmpeg` to assemble each cut into an
H.264 MP4 with soft subtitles and a still `poster.png`:

```sh
# Check link state and provenance of the shared video store
bun run agent-tool videos status

# Link this clone's .videos to the shared matrix-artifacts store
bun run agent-tool videos link --apply

# Capture and assemble all automated cuts under the store lock (records capture.json)
bun run agent-tool videos capture --apply

# Capture and assemble a single cut
bun run agent-tool videos capture --apply -- -g hero-45s

# Inspect ffmpeg arguments for an already-captured cut (or pass --videos-dir for a local copy)
bun run videos:assemble -- --cut hero-45s --dry-run
```

`bun run videos` requires `ffmpeg` on `PATH` and trims the setup pre-roll
before Beat 1 using `clipStartMs` from `timeline.json`. Transitions between
subsequent beats stay visible in the continuous desktop capture, while the
caption tracks align to each settled beat. In a linked clone, direct runs of
`bun run videos` and non-dry-run `bun run videos:assemble` against `.videos`
are refused so every shared capture runs under `agent-tool videos capture --apply`
with `.videos.capture.lock` and `.videos/capture.json` provenance. Do not commit
rendered video binaries to this repository (`.videos` is gitignored without a
trailing slash so the store symlink is ignored too, and `binaries.allow` is
empty in [`agent-tool.json`](../../agent-tool.json)).
