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

## Commands

```sh
bun run build:metrics                     # build dist/ and brand icons
bun run --cwd packages/metrics dev        # build and preview on :4174
bun run metrics:lines                     # incrementally append new commit days
bun run --filter=metrics test             # validate data, logic, and SEO output
```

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
