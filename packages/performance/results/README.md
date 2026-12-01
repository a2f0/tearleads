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
| [Epoch 4](epoch-4/TRENDS.md) | active | 5 | `e32782213` -> `df23140e5` | [manifest.json](epoch-4/manifest.json) |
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

Baseline `e32782213` -> Latest `df23140e5` (5 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 64 tables | -2 (-3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 17 phases | +2 (+13.3%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 200 reqs | -51 (-20.3%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,606,229 B | +529 (+0%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,144,847 B | -124,441 (-9.8%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 68,514 B | -44,578 (-39.4%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,364 stmts | -2,661 (-9.2%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,329 stmts | -2,533 (-10.6%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,370 stmts | -934 (-5.7%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,219 repeats | -245 (-16.7%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 68,237 stmts | -5,374 (-7.3%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,242 stmts | -940 (-10.2%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 12,307.7 ms | +76.3 (+0.6%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 262.1 ms | +211.3 (+415.9%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,588 reqs | -876 (-19.6%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 98,524 stmts | -19,587 (-16.6%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,329 repeats | -1,903 (-26.3%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 227,956 stmts | -15,663 (-6.4%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,896 B | -3 (0%) | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,570 B | -233,815 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 105 stmts | -56 (-34.8%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,859 B | -39,532 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 31 reqs | -29 (-48.3%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,621,295 B | -8,129,702 (-55.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 20 reqs | -159 (-88.8%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 15 reqs | -42 (-73.7%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 8,063.5 ms | -16,140 (-66.7%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,052,319 B | -400,998 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 946.5 stmts | -2,994 (-76%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 7,230,863 B | -23,978,424 (-76.8%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 6,673 stmts | -1,490 (-18.3%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |
| `002-batch-writer-projections` | checkpoint | `ae46e3c2c` | #3520 | #3499, #3500 | Batch container/document writer projections & compact v2 grants | 21 improved, 1 regressed, 1 tradeoffs |
| `003-batch-document-pulls` | checkpoint | `04e5db5d9` | #3523 | #3498, #3500 | Batch read-only document pulls & 32-way metadata pool | 15 improved, 1 regressed, 1 tradeoffs |
| `004-pipeline-crawl-and-sqlite` | checkpoint | `df23140e5` | — | — | Pipeline crawl metadata, batch cross-lane projections, skip empty leaves, and trim SQLite | 14 improved, 3 regressed, 3 tradeoffs |
