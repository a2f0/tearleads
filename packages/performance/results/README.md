# Performance results

Structured longitudinal performance ledger for Tearleads (**Epoch 4**).
Previous ad-hoc Epoch 1 markdown reports were pruned when Epoch 2 began so every
checkpoint is machine-readable JSON with automated improvement, regression, and
cross-dimension tradeoff analysis.

- Manifest: [epoch-4/manifest.json](epoch-4/manifest.json)
- Full trend & tradeoff report: [epoch-4/TRENDS.md](epoch-4/TRENDS.md)
- Raw captures remain private under `.test_files/performance/`.
- One [measurement sweep](../measurement-sweep.md) fills a snapshot.

## Epochs

| Epoch | Status | Checkpoints | Revisions | Manifest |
| --- | --- | ---: | --- | --- |
| [Epoch 4](epoch-4/TRENDS.md) | active | 5 | `e32782213` -> `c2ad66813` | [manifest.json](epoch-4/manifest.json) |
| [Epoch 3](epoch-3/TRENDS.md) | final | 5 | `200b32be7` -> `8e1d8e757` | [manifest.json](epoch-3/manifest.json) |
| [Epoch 2](epoch-2/TRENDS.md) | final | 8 | `53819b364` -> `a753e3f19` | [manifest.json](epoch-2/manifest.json) |

## Commands

```sh
bun run perf:sweep
bun run perf:epoch record [--epoch <n>] --id <seq-slug> --label '<description>' \
  --sweep .test_files/performance/sweep-<run>.json
bun run perf:epoch analyze --from 000-baseline --to <latest-id>
bun run perf:epoch analyze --from-epoch <n> --to-epoch <m>
bun run perf:epoch annotate --id <seq-slug> --pr <number>
bun run perf:epoch render [--epoch <n>]
```

## Epoch 4 Scorecard (`000-baseline` -> `004-pipeline-crawl-and-sqlite`)

Baseline `e32782213` -> Latest `c2ad66813` (5 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 64 tables | -2 (-3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 17 phases | +2 (+13.3%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 200 reqs | -51 (-20.3%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,607,395 B | +1,695 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,144,157 B | -125,131 (-9.9%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 68,498 B | -44,594 (-39.4%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,296 stmts | -2,729 (-9.4%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,282 stmts | -2,580 (-10.8%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,324 stmts | -980 (-6%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,218 repeats | -246 (-16.8%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 68,147 stmts | -5,464 (-7.4%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,222 stmts | -960 (-10.5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,192.7 ms | -1,038.7 (-8.5%) | improved |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 47.1 ms | -3.7 (-7.3%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,571 reqs | -893 (-20%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 98,234 stmts | -19,877 (-16.8%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,329 repeats | -1,903 (-26.3%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 227,427 stmts | -16,192 (-6.6%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,564 B | -233,821 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 105 stmts | -56 (-34.8%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,859 B | -39,532 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 29 reqs | -31 (-51.7%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,536,490 B | -8,214,507 (-55.7%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 21 reqs | -158 (-88.3%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 15.5 reqs | -41.5 (-72.8%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 7,926.5 ms | -16,277 (-67.3%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,052,332 B | -400,985 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 970.5 stmts | -2,970 (-75.4%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 7,296,856.5 B | -23,912,430.5 (-76.6%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 6,673 stmts | -1,490 (-18.3%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |
| `002-batch-writer-projections` | checkpoint | `ae46e3c2c` | #3520 | #3499, #3500 | Batch container/document writer projections & compact v2 grants | 21 improved, 1 regressed, 1 tradeoffs |
| `003-batch-document-pulls` | checkpoint | `04e5db5d9` | #3523 | #3498, #3500 | Batch read-only document pulls & 32-way metadata pool | 15 improved, 1 regressed, 1 tradeoffs |
| `004-pipeline-crawl-and-sqlite` | checkpoint | `c2ad66813` | — | #3497 | Pipeline crawl metadata, batch cross-lane projections, skip empty leaves, and trim SQLite | 16 improved, 1 regressed, 1 tradeoffs |
