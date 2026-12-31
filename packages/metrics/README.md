# metrics

The static engineering, performance, API surface, and formal verification
metrics site at [metrics.tearleads.com](https://metrics.tearleads.com)
(`metrics-staging.tearleads.com` on staging).

## Data sources

- **Performance epochs**: read directly at build time from
  [`packages/performance/results/`](../performance/results/README.md)
  (`epoch-*/manifest.json` and `snapshots/*.json`). Recording a checkpoint with
  `bun run perf:epoch record` feeds the site automatically without duplicating
  snapshot files.
- **Rust / WASM core benchmarks**: read directly at build time from
  `packages/performance/results/rust-core/benchmarks.json`. From merged `main`,
  build the WASM core (`bun run --cwd packages/core build`), record a
  checkpoint with `bun run perf:rust-core -- --record` (passing `--id`,
  `--label`, and `--pr`), and refresh codebase/API history with
  `bun run metrics:lines`. Each checkpoint benchmarks Tearleads' active
  `@tearleads/crypto` exports (one suite per migration slice) and records WASM
  binary size, machine-local cold instantiation (`wasm.initMs`), and speedups.
  Ship the updated JSON files via `ship-pr`, then publish from clean `main`
  with `scripts/deploy/deployStagingMetrics.sh --skip-terraform` and
  `scripts/deploy/deployProductionMetrics.sh --skip-terraform`. The tab groups
  operations by slice: an operation with a Rust service is compared against
  `@tearleads/core` (Rust WASM + Protobuf FFI), and one still on JavaScript is
  listed as not yet migrated and left out of the speedups. See the
  [Rust core benchmarks](../performance/rust-core-benchmarks.md) for the suites,
  the carried JavaScript baselines, and each flag.
- **Engine worker benchmarks**: read at build time from
  `packages/performance/results/engine-worker/benchmarks.json` and shown on the
  Rust / WASM Core tab: cross-browser `/engine-worker.js` latency and memory,
  the worker stack size per checkpoint, and per-crate size of both WASM
  artifacts. The [ledger README](../performance/results/engine-worker/README.md)
  describes recording a checkpoint with `bun run perf:engine-worker:record`.
- **Codebase line counts**: read from `packages/metrics/data/codebaseLines.json`,
  which `bun run metrics:lines` updates incrementally from first-parent git
  history using `tokei`. It mirrors
  [`scripts/checks/countLines.ts`](../../scripts/checks/countLines.ts) for
  test/module classification and Drizzle schema snapshot exclusion
  (`drizzle*/meta/*_snapshot.json`), and additionally tracks generated/data
  JSON (`generated/openapi.json`, metrics/performance snapshots, formal vectors,
  `test-timings.json`, `e2e-timings.json`) separately in `generated` outside
  `source` so regenerating specs or snapshots does not move hand-authored
  source counts or cleanup-pass deltas.
- **Cleanup passes**: the same file records the size before and after each
  [cleanup pass](#cleanup-passes).
- **API surface**: read from `packages/metrics/data/apiSurface.json`, which
  `bun run metrics:lines` (or `bun run metrics:api` alone) updates
  incrementally from the same first-parent commit days. Each pending day is
  checked out in a temporary worktree, installed from its own lockfile with
  `bun install --frozen-lockfile --ignore-scripts` (skipped while the lockfile
  is unchanged), and probed by
  [`scripts/probeApiRoutes.ts`](scripts/probeApiRoutes.ts), which imports that
  day's Hono app (`routeApp` from `packages/api/src/routeApp.ts`, or `app` from
  `packages/api/src/index.ts` before April 2026) and prints its route table.
  An endpoint is one `METHOD /path` pair, with `:param` written as `{param}`
  and `ALL` middleware dropped. Reading the live route table counts every era
  the same way: `generated/openapi.json` covers every route only from August 2026,
  and matches the probe on every day since except when an endpoint shipped
  before its spec entry. The file stores each day's endpoint count with the
  endpoints added and removed since the day before; loading it replays those
  changes and rejects any day whose count disagrees. When a recorded day no
  longer matches HEAD's last commit for that date, it and every later day are
  measured again, since each day's changes depend on the day before.
- **Code health**: read from `packages/metrics/data/codeHealth.json`
  (`schemaVersion` 1, a closed key set), which `bun run metrics:health`
  ([`scripts/collectCodeHealth.ts`](scripts/collectCodeHealth.ts)) updates
  incrementally from the same first-parent commit days. Daily readings come
  straight from Git objects, with no checkout: the duplication ratchet
  (`scripts/checks/duplicationBaseline.json`: total, directories, the five
  largest), the source-shape baseline (over-limit files, suppressions,
  approved `export *` barrels), the schema and contract surface (tables,
  indexes, and migrations of the newest Drizzle Postgres snapshot, tables and
  migrations in `generated/database/sqlite.json`, and the OpenAPI artifact's
  operations, named schemas, and response fields with references expanded),
  test scale (`*.test.*` files and the lines opening a `test`/`it` case, Rust
  `#[test]`s, Playwright `*.spec.ts` files and tests), and the committed
  `test-timings.json` tables (total, p95 file, slowest file). A reading whose
  file did not exist yet on that day is `null`. Sampled readings check the
  sample commit out in a temporary worktree and are cached by commit, so a
  run measures only new samples: weekly (the last commit day of each ISO
  week, plus the newest day) `agent-tool deslop` and `agent-tool
  state-machines` lead counts, run with this checkout's pinned agent-tool so
  every era is scored alike, and that commit's own
  `bun run report:dependencies:json` topology (modules, packages, subsystems,
  cross-package edges, largest fan-in and fan-out); and monthly (the last
  commit day of each month, plus the newest day) the built client footprint
  (`tearleads_wasm_bg.wasm`, `tearleads_engine_wasm.wasm`, `sqlite3.wasm`,
  and app-web JS and CSS, raw and gzip), built with that commit's pinned Bun
  and Rust where installed. The file records both cadences under `sampling`.
  A command or build an old commit lacks or fails records `null` and the
  run continues. The Codebase tab shows these as its Code Health view
  (`#health`), beside the Lines view.
- **Formal verification**: read from
  `packages/metrics/data/formalVerification.json`, which `bun run metrics:lines`
  (or `bun run metrics:formal` alone) updates incrementally from the same
  first-parent commit days by reading each day's checkout as plain files, with
  no compilation ([`src/formal/formalInspect.ts`](src/formal/formalInspect.ts)).
  For TLA+ it records the `.tla` modules under `formal/` and their non-blank
  lines, the models registered in `protocol-models.txt`, the negative controls
  and recorded TLC seconds in `protocol-negative-control-durations.txt` and
  `protocol-model-durations.txt` (read from `formal/tla/`, or `formal/` before
  December 2026), and the rows of every `| Model action | Production … |`
  abstraction-map table. For Lean 4 it records the `.lean` files under
  `formal/`, their `theorem` and `lemma` declarations, and the cases in every
  top-level array of `formal/lean/vectors/*.json`. For Rust it records the
  `#[kani::proof]` harnesses, the `bolero::check!()` fuzz targets, and the
  `.hex` seed corpora (one seed per non-comment line) under
  `packages/core/crates/`. A file a day lacks counts as 0, so the duration
  ledgers (committed 2026-11-26) report no negative controls or TLC seconds
  before then even though the controls existed. The file holds one closed
  `schemaVersion: 1` row per day; the reader rejects any missing, extra, or
  mistyped key. The Formal Verification tab draws each layer's growth, the
  recorded TLC runtime budget, and the latest layer inventory.
- **Milestones**: read from `packages/metrics/data/milestones.json`
  (`schemaVersion: 1`, closed schema validated in
  [`src/milestones.ts`](src/milestones.ts)), combining curated architecture,
  performance, formal verification, and quality events with derived Epoch
  boundaries and engine-worker baseline markers. Synchronized dashed vertical
  milestone lines and accessible hover/focus markers appear on every daily and
  weekly time-series SVG chart whose date span includes them.
- **External feeds (Agent Reviews, CI & Delivery, and Nightly Probes)**:
  optional static feeds generated outside Git into `matrix-artifacts` and
  preflighted before deploys by
  [`checkExternalFeed.sh`](scripts/checkExternalFeed.sh) +
  [`validateExternalFeed.ts`](scripts/validateExternalFeed.ts)
  (`checkReviewsSummary.sh` and `validateReviewsSummary.ts` remain as wrappers
  for `reviews`). Each feed resolves its `*_PATH` env var, then
  `MATRIX_ARTIFACTS_DIR/<relative-path>`, then up to three parent directories
  for `matrix-artifacts/<relative-path>`, enforcing a default 36-hour max age
  (`*_MAX_AGE_HOURS`):
  - `reviews`: `REVIEWS_SUMMARY_PATH` (`reviews/summary.json`, override
    `--without-reviews`) — renders the `#reviews` tab. The reader accepts
    `schemaVersion` 1 and 2, each against its own exact key set. A version 2
    summary also renders the author harness × reviewer matrix, diff-size
    buckets, token and cache efficiency, retries and turnaround, the
    per-repository breakdown, and a run explorer through
    [`reviewsExplorer.ts`](src/reviews/reviewsExplorer.ts) and
    [`reviewsExplorerState.ts`](src/reviews/reviewsExplorerState.ts).
  - `ci`: `CI_TIMINGS_PATH` (`tearleads/ci-timings.json`, override
    `--without-ci`) — renders CI wall-clock and queue start-lag trends,
    workflow summaries, critical-path (`lastToFinish`) shares, Turbo cache hit
    rates, rerun/flakiness trends, and nightly verification streaks on the
    `#ci` (**CI & Delivery**) tab.
  - `delivery`: `DELIVERY_SUMMARY_PATH` (`tearleads/delivery.json`, override
    `--without-delivery`) — renders merged PR throughput, open-to-merge lead
    time, PR size distribution, Conventional Commit type mix, and optional
    public repository traffic on `#ci`. The `#ci` tab appears whenever either
    `ci` or `delivery` is loaded.
  - `nightly-probes`: `NIGHTLY_PROBES_PATH` (`tearleads/nightly-probes.json`,
    override `--without-nightly-probes`) — optional when absent on disk,
    validated against closed `schemaVersion: 1` and freshness when present or
    explicitly set. Renders the visually distinct **Automated Nightly Watch**
    panel (`#nightly-probes`) with step-regression alert badges
    (`#nightly-probes-alerts`) at the bottom of Performance Epochs: WASM size
    and top-8 crates (`tearleads_wasm_bg.wasm` and
    `tearleads_engine_wasm.wasm`), cross-browser engine-worker latencies, live
    production site load (`tearleads.com` and `app.tearleads.com`), and
    inventory / request-canary drift. Recorded with
    `bun run metrics:nightly-probes` (`--out`, `--force`, `--probes`,
    `--timeout-ms`, `--json`; relative `--out` resolves against `INIT_CWD` or
    the repository root), which skips unchanged `HEAD` revisions after a prior
    `ok` run covering the selected probes (refreshing `generatedAt`; pass
    `--force` or `--force --probes liveSites` to re-measure production sites
    without a new commit), rebuilds runtime artifacts via `build:runtime`
    before `engineWorker`/`canaries`, isolates each sub-probe with explicit
    per-command timeouts, and strips hostnames, usernames, and local paths
    before atomic writes.
    Step regressions flag WASM / worker bundle gzip (+2% or +20 KB),
    engine-worker median latency (+15%), live-site ready median (+20%) or
    transferred bytes (+10%), inventory canary budget violations (`> 0`), and
    canary totals (+10%) or failed phases (`> 0`).
  CI builds (`bun run build:metrics` with all feed env vars unset) omit the
  external tabs and `#nightly-probes` cleanly. Deployment scripts fail closed
  when `reviews`, `ci`, or `delivery` is missing, malformed, or stale unless the
  corresponding `--without-*` flag is passed. `src/fixtures/reviewsSummary.json`
  (v1), `src/fixtures/reviewsSummaryV2.json`, `src/fixtures/ciTimings.json`,
  `src/fixtures/deliverySummary.json`, and `src/fixtures/nightlyProbes.json` are
  the committed test fixtures; point their env vars at absolute fixture paths
  before `bun run build:metrics` to preview locally.

The Codebase tab's Lines view module filters (every module by default) redraw its
totals and charts for the chosen modules. Below the per-module breakdown, a bar
chart ranks the 50 commit days that added the most code (net source and test
lines against the previous commit day), largest first; each bar is as tall as
its lines against the largest day's and shows its date and split on hover or
focus. The build and the filters draw it with the same
[`largestDaysChart`](src/pageLogic.ts) in `src/pageLogic.ts`.
A Languages over time chart ([`src/languageMix.ts`](src/languageMix.ts))
stacks each day's share of code lines for TypeScript (with TSX), Rust, TLA+,
Lean, SQL, Shell, and Other across the whole repository. `tokei` has no TLA+
definition, so `.tla` specs are not counted yet and the chart says so.

Each Performance Epochs scope also tables the wire-waste fields under
`canaries.redundantBytes` (echoed, redelivered, and re-downloaded upload
bytes, manifest citations, WebSocket hints) and the top API DB routes across
checkpoints with their rank shift; the checkpoint inspector lists the same
fields against the previous checkpoint
([`src/epochs/epochHotspots.ts`](src/epochs/epochHotspots.ts)).

## Interactive UX & Static Exports

- **Executive Pulse Overview** (`#pulse-overview`): compact landing strip above
  the tabs summarizing each loaded domain with its headline KPI, 30-day inline
  SVG sparkline, delta badge, collector freshness timestamp, stale-collector
  warning pill (>48h lag behind the newest build feed), and direct jump link to
  each section.
- **Time-Window & Moving-Average controls** (`#ts-controls`): pure explicit
  state machine in [`src/timeSeriesLogic.ts`](src/timeSeriesLogic.ts) toggling
  `30d`, `90d`, and `All` windows plus `Off`, `7d MA`, and `30d MA` overlays
  across daily/weekly SVG charts (re-projecting milestone markers cleanly as
  you zoom, and degrading to static `All` SVGs when JS is disabled).
- **Checkpoint `Compare A -> B` selector** (`#cp-compare-controls`): pure
  explicit state machine in
  [`checkpointCompareLogic.ts`](src/checkpoints/checkpointCompareLogic.ts)
  inside the Epoch Inspector comparing any two checkpoints within or across
  epochs (defaulting to previous → selected) across scorecard metrics and wire
  waste.
- **Public static JSON exports** (`/data/*.json`): fail-closed allowlisted
  exports built by [`src/staticExports.ts`](src/staticExports.ts) with
  `data/index.json` indexing every active dataset (`epochs.json`,
  `codebase.json`, `code-health.json`, `api-surface.json`, `formal.json`,
  `rust-core.json`, `engine-worker.json`, `milestones.json`, and loaded
  external feeds `reviews.json`, `ci-timings.json`, `delivery.json`, and
  `nightly-probes.json`). Every dataset passes closed-schema loading and
  explicit allowlist field projection,
  and `assertPublicExportSafe` fails closed on forbidden keys (`branch`,
  `machineId`, `hostname`, `email`, `secret`, `token`, `rawSnapshot`, etc.) and
  leaked local path, email, or secret token patterns.
- **Self-hosted SVG badges** (`/badges/*.svg`): accessible flat shields-style
  badges built by [`src/badges.ts`](src/badges.ts) for `endpoints.svg`,
  `tla-models.svg`, `lean-theorems.svg`, `engine-wasm.svg`, `ci-p50.svg`, and
  `review-runs.svg` (emitting `n/a` when an optional feed is absent). `_headers`
  serves `/data/*` as `application/json; charset=utf-8` and `/badges/*` as
  `image/svg+xml`.

## Commands

```sh
bun run build:metrics                     # build dist/ and brand icons
bun run --cwd packages/metrics dev        # build and preview on :4174
bun run metrics:lines                     # append new commit days, cleanup passes, API surface, and formal verification
bun run metrics:lines --full              # recompute all of them
bun run metrics:api                       # append new API surface days only
bun run metrics:api --full                # re-probe every commit day's API routes
bun run metrics:formal                    # append new formal verification days only
bun run metrics:formal --full             # re-read every commit day's formal files
bun run metrics:health                    # append new code health days and samples
bun run metrics:health --full             # remeasure every day and sample
bun run metrics:health --ref origin/main  # walk a specific ref's first-parent history
bun run metrics:health --no-footprint     # skip the build-dependent footprint samples
bun run metrics:health --footprint weekly # sample the footprint weekly instead of monthly
bun run metrics:nightly-probes [--force] [--probes <csv>] [--json]  # record fixed-hardware nightly probes
bun run metrics:stabilization-gate [--ref origin/main] [--strict] [--json]  # check post-#4643 roadmap stabilization gate
bun run metrics:lines --pr <n> --agent "<agent>" --effort "<effort>"
bun run --filter=metrics test             # validate data, logic, and SEO output
```

## Cleanup passes

A cleanup pass is a squash-merged `refactor`, `cleanup`, or `test` pull request
whose description says `deslop` (a `deslopify-refactor` pass or multi-wave
campaign) or `greenfield` (a `greenfield-reset` scrub), such as
`refactor(app): deslop calendar helpers`, `test(api): deslop route fixtures`, or
`cleanup: drop greenfield backup bridges`. Other types and wording are not
recorded, so title passes that way; a `chore` subject never counts as one.
`bun run metrics:lines` measures each pass at its first parent and at its squash
commit, prints every recorded pass with its change in code lines, and the
Codebase tab's Lines view lists each pass's agent/effort attribution (when
recorded) and source, test, and file deltas.

When a pass's pull requests have merged:

1. On an updated `main`, run
   `bun run metrics:lines --pr <number> --agent "<agent>" --effort "<effort>"`
   (repeating `--pr <number>` for each pass PR this agent completed so other
   agents' unrecorded passes are not misattributed) and check that its list
   includes every merged pass. Historical passes without attribution stay as-is
   and do not need backfilling.
2. Ship `packages/metrics/data/codebaseLines.json`, and
   `packages/metrics/data/apiSurface.json` when the same run changed it,
   through `ship-pr` as `chore(metrics): record cleanup passes`. The
   collectors walk `HEAD`'s first-parent history, which on a branch that
   merged `main` runs through the branch's own commits. So when GitHub
   reports a conflict in these files, merge the pinned base, rerun step 1
   with the same `--pr`, `--agent`, and `--effort` flags in a clean
   checkout detached at the newly fetched `origin/main`, and copy both files
   over rather than resolving the data by hand.
3. Once that merges, publish from the updated `main` with
   `scripts/deploy/deployProductionMetrics.sh --skip-terraform`, plus
   `scripts/deploy/deployStagingMetrics.sh --skip-terraform` while staging
   runs (requires a fresh external reviews summary from matrix's
   `bun run reviews:report`, or pass `--without-reviews`), and check that the
   live Codebase tab's Lines view shows the passes and the API Surface tab
   shows the latest commit day.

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
# Deploy without specific optional external feeds:
scripts/deploy/deployProductionMetrics.sh --without-reviews --without-ci --without-delivery --without-nightly-probes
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

## Automation, R2 layout & recovery

### Scheduled automation

- **Nightly (`0 1 * * *`)**: a `no_agent: true` Hermes cron job runs
  `~/.hermes/scripts/tearleads-metrics-nightly.sh` (superseding
  `tearleads-reviews-metrics.sh`) against dedicated clean `main` clones
  (`~/github/matrix-hermes` and `~/github/tearleads-hermes`). It refreshes
  `reviews:report` (schema v2), `ci:report` (with R2 mirror), `delivery:report`,
  and `tearleads:probes` (fixed-hardware M2 Pro probes gated on `main`
  advancing, with per-probe timeouts and soft-fail isolation so a transient
  browser or network failure never blocks publishing Reviews, CI, or Delivery).
  It then deploys production via
  `./scripts/deploy/deployProductionMetrics.sh --skip-terraform`, runs
  `agent-tool seo probe`, and verifies live section IDs, the generated UTC
  stamp, `/data/index.json`, and `/badges/*.svg` with a bounded retry loop (6
  attempts x 5s with `Cache-Control: no-cache`).
- **Weekly Sunday (`0 4 * * 0`)**: refreshes the committed Git baselines
  (`packages/metrics/data/codebaseLines.json`, `apiSurface.json`,
  `formalVerification.json`, and `codeHealth.json`) via `bun run metrics:lines`
  and `bun run metrics:health` and opens a reviewed PR so committed baselines
  stay current without nightly commit churn (see
  [Cleanup passes](#cleanup-passes) for resolving baseline file conflicts).

### External artifact & private R2 layout

- **Local `matrix-artifacts` paths**:
  - `reviews/summary.json`
  - `tearleads/ci-timings.json`
  - `tearleads/delivery.json`
  - `tearleads/nightly-probes.json`
- **Private R2 mirror layout** (under the configured prefix in the matrix R2
  bucket):
  - `reviews/v1/`: raw review ledger events synced by `agent-tool reviews sync`.
  - `ci-timings/v1/a2f0/tearleads/`: private per-workflow run stores plus
    aggregated `ci-timings.json`, preserving history past GitHub's 90-day TTL.
  - `nightly-probes/v1/a2f0/tearleads/nightly-probes.json`: fixed-hardware
    probe history mirrored by matrix `bun run tearleads:probes --mirror-r2`.

### Recovery procedures

- **Stale or missing feed blocking deploy**: refresh the feed from `matrix`
  (`bun run reviews:report`, `bun run ci:report`, `bun run delivery:report`, or
  `bun run tearleads:probes`), or bypass one feed for an urgent manual deploy
  with `--without-reviews`, `--without-ci`, `--without-delivery`, or
  `--without-nightly-probes` (`nightly-probes` only blocks when present and
  stale or malformed, never when absent).
- **Transient nightly probe failure**: soft-fail isolation records failed
  sub-probes (`status: "failed"`) and marks the run `"partial"` or `"failed"`
  without aborting the nightly publish. Once the transient issue clears, rerun
  `bun run metrics:nightly-probes --force --probes <name>` (or
  `bun run tearleads:probes --force --mirror-r2` from `matrix`).
- **Restoring history from private R2**: rerun from `matrix` to rehydrate local
  artifacts from R2 (`ci:report` and `tearleads:probes` read and merge existing
  R2 history before writing local files and mirroring back):

  ```sh
  bun run reviews:report --r2-env-file <reader.env>
  bun run ci:report --mirror-r2 --r2-env-file <uploader.env>
  bun run tearleads:probes --mirror-only --mirror-r2 --r2-env-file <uploader.env>
  ```

- **Post-deploy edge propagation lag**: rerun the live verification check or
  `agent-tool seo probe --page metrics.tearleads.com /` after Cloudflare edge
  propagation settles (handled automatically in nightly runs by the 6 x 5s
  `Cache-Control: no-cache` retry loop).
