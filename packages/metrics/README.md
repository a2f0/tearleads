# metrics

The static engineering and performance metrics site at
[metrics.tearleads.com](https://metrics.tearleads.com)
(`metrics-staging.tearleads.com` on staging).

## Data sources

- **Performance epochs**: read directly at build time from
  [`packages/performance/results/`](../performance/results/README.md)
  (`epoch-*/manifest.json` and `snapshots/*.json`). Recording a checkpoint with
  `bun run perf:epoch record` feeds the site automatically without duplicating
  snapshot files.
- **Codebase line counts**: read from `packages/metrics/data/codebaseLines.json`,
  which `bun run metrics:lines` updates incrementally from first-parent git
  history using `tokei`. It mirrors
  [`scripts/checks/countLines.ts`](../../scripts/checks/countLines.ts) for
  test/module classification and Drizzle schema snapshot exclusion
  (`drizzle*/meta/*_snapshot.json`), and additionally tracks generated/data
  JSON (`docs/openapi.json`, metrics/performance snapshots, formal vectors,
  `test-timings.json`) separately in `generated` outside `source` so
  regenerating specs or snapshots does not move hand-authored source counts or
  cleanup-pass deltas.
- **Cleanup passes**: the same file records the size before and after each
  [cleanup pass](#cleanup-passes).

The Codebase Lines tab's module filters (every module by default) redraw its
totals and charts for the chosen modules. Below the per-module breakdown, a bar
chart ranks the 50 commit days that added the most code (net source and test
lines against the previous commit day), largest first; each bar is as tall as
its lines against the largest day's and shows its date and split on hover or
focus. The build and the filters draw it with the same `largestDaysChart` in
`src/pageLogic.ts`.

## Commands

```sh
bun run build:metrics                     # build dist/ and brand icons
bun run --cwd packages/metrics dev        # build and preview on :4174
bun run metrics:lines                     # append new commit days and cleanup passes
bun run metrics:lines --full              # recompute all commit days and cleanup passes
bun run metrics:lines --pr <n> --agent "<agent>" --effort "<effort>"
bun run --filter=metrics test             # validate data, logic, and SEO output
```

## Cleanup passes

A cleanup pass is a squash-merged `refactor`, `cleanup`, or `test` pull request
whose description says `deslop` (a `deslopify-refactor` or `deslop-campaign`
pass) or `greenfield` (a `greenfield-reset` scrub), such as
`refactor(app): deslop calendar helpers`, `test(api): deslop route fixtures`, or
`cleanup: drop greenfield backup bridges`. Other types and wording are not
recorded, so title passes that way; a `chore` subject never counts as one.
`bun run metrics:lines` measures each pass at its first parent and at its squash
commit, prints every recorded pass with its change in code lines, and the
Codebase Lines tab lists each pass's agent/effort attribution (when recorded)
and source, test, and file deltas.

When a pass's pull requests have merged:

1. On an updated `main`, run
   `bun run metrics:lines --pr <number> --agent "<agent>" --effort "<effort>"`
   (repeating `--pr <number>` for each pass PR this agent completed so other
   agents' unrecorded passes are not misattributed) and check that its list
   includes every merged pass. Historical passes without attribution stay as-is
   and do not need backfilling.
2. Ship `packages/metrics/data/codebaseLines.json` through `ship-pr` as
   `chore(metrics): record cleanup passes`.
3. Once that merges, publish from the updated `main` with
   `scripts/deploy/deployProductionMetrics.sh --skip-terraform`, plus
   `scripts/deploy/deployStagingMetrics.sh --skip-terraform` while staging
   runs, and check the live Codebase Lines tab shows the passes.

## Deployment

`packages/metrics` deploys to Cloudflare Workers Static Assets with independent
Terraform custom-domain stacks:

| Environment | Worker | Hostname | Terraform state |
| --- | --- | --- | --- |
| Production | `tearleads-metrics-prod` | `metrics.tearleads.com` | `prod/metrics/terraform.tfstate` |
| Staging | `tearleads-metrics-staging` | `metrics-staging.tearleads.com` | `staging/metrics/terraform.tfstate` |

```sh
scripts/deploy/deployStagingMetrics.sh
scripts/deploy/deployProductionMetrics.sh
```

Production builds (`PUBLIC_ENVIRONMENT=production`) emit canonical URLs,
OpenGraph tags, JSON-LD, and `sitemap.xml`. Staging builds
(`PUBLIC_ENVIRONMENT=staging`) omit canonical URLs and `sitemap.xml` and add
`noindex, nofollow` metadata plus the `X-Robots-Tag: noindex, nofollow` header.
Both full-tier deployment scripts
([`scripts/deploy/deployStaging.sh`](../../scripts/deploy/deployStaging.sh) and
[`scripts/deploy/deployProduction.sh`](../../scripts/deploy/deployProduction.sh))
and teardown ([`scripts/deploy/destroyTier.sh`](../../scripts/deploy/destroyTier.sh))
include `metrics`.
