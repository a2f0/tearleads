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
| [Epoch 4](epoch-4/TRENDS.md) | active | 3 | `e32782213` -> `ae46e3c2c` | [manifest.json](epoch-4/manifest.json) |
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

## Epoch 4 Scorecard (`000-baseline` -> `002-batch-writer-projections`)

Baseline `e32782213` -> Latest `ae46e3c2c` (3 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 18 phases | +3 (+20%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 211 reqs | -40 (-15.9%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,607,826 B | +2,126 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,143,864 B | -125,424 (-9.9%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 69,927 B | -43,165 (-38.2%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,671 stmts | -2,354 (-8.1%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,587 stmts | -2,275 (-9.5%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,501 stmts | -803 (-4.9%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,219 repeats | -245 (-16.7%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,249 stmts | -1,362 (-1.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,908 stmts | -274 (-3%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,397.2 ms | -834.2 (-6.8%) | improved |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 47.2 ms | -3.6 (-7.1%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,738 reqs | -726 (-16.3%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 100,670 stmts | -17,441 (-14.8%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,288 repeats | -1,944 (-26.9%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 234,969 stmts | -8,650 (-3.6%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,442 B | -233,943 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,858 B | -39,533 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 37 reqs | -23 (-38.3%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,872,970 B | -7,878,027 (-53.4%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 73 reqs | -106 (-59.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 31.5 reqs | -25.5 (-44.7%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 15,637.5 ms | -8,566 (-35.4%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,053,075 B | -400,242 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 2,199.5 stmts | -1,741 (-44.2%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 10,329,296 B | -20,879,991 (-66.9%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 7,555 stmts | -608 (-7.4%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |
| `002-batch-writer-projections` | checkpoint | `ae46e3c2c` | #3520 | #3499, #3500 | Batch container/document writer projections & compact v2 grants | 21 improved, 1 regressed, 1 tradeoffs |
