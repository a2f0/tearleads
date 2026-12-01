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
  history using `tokei` and the classification rules of
  [`scripts/checks/countLines.ts`](../../scripts/checks/countLines.ts).
- **Cleanup passes**: the same file records the size before and after each
  [cleanup pass](#cleanup-passes).

## Commands

```sh
bun run build:metrics                     # build dist/ and brand icons
bun run --cwd packages/metrics dev        # build and preview on :4174
bun run metrics:lines                     # append new commit days and cleanup passes
bun run metrics:lines --agent "<agent>" --effort "<effort>"
bun run --filter=metrics test             # validate data, logic, and SEO output
```

## Cleanup passes

A cleanup pass is a squash-merged `refactor` or `cleanup` pull request whose
description says `deslop` (a `deslopify-refactor` pass) or `greenfield` (a
`greenfield-reset` scrub), such as `refactor(app): deslop calendar helpers` or
`cleanup: drop greenfield backup bridges`. Other types and wording are not
recorded, so title passes that way; a `chore` subject never counts as one.
`bun run metrics:lines` measures each pass at its first parent and at its squash
commit, prints every recorded pass with its change in code lines, and the
Codebase Lines tab lists each pass's agent/effort attribution (when recorded)
and source, test, and file deltas.

When a pass's pull requests have merged:

1. On an updated `main`, run
   `bun run metrics:lines --agent "<agent>" --effort "<effort>"` (passing the
   agent/model and effort level used to complete the pass; add `--pr <number>`
   to target specific already-recorded passes without re-measuring) and check
   that its list includes every merged pass. Historical passes without
   attribution stay as-is and do not need backfilling.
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
