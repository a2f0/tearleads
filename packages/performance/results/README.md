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
| [Epoch 4](epoch-4/TRENDS.md) | active | 2 | `e32782213` -> `e0f282cc2` | [manifest.json](epoch-4/manifest.json) |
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

## Epoch 4 Scorecard (`000-baseline` -> `001-api-policy-and-projection-reads`)

Baseline `e32782213` -> Latest `e0f282cc2` (2 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 15 phases | 18 phases | +3 (+20%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 230 reqs | -21 (-8.4%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,602,212 B | -3,488 (-0.2%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,263,227 B | -6,061 (-0.5%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 111,684 B | -1,408 (-1.2%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 27,144 stmts | -1,881 (-6.5%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 22,102 stmts | -1,760 (-7.4%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,505 stmts | -799 (-4.9%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,218 repeats | -246 (-16.8%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,530 stmts | -1,081 (-1.5%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,916 stmts | -266 (-2.9%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,682.2 ms | -549.2 (-4.5%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 54.4 ms | +3.6 (+7.1%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 2 queries | +1 (+100%) | REGRESSED |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 4,209 reqs | -255 (-5.7%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 107,120 stmts | -10,991 (-9.3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,380 repeats | -1,852 (-25.6%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 237,987 stmts | -5,632 (-2.3%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,415 B | -233,970 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,857 B | -39,534 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 57 reqs | -3 (-5%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 10,433,794 B | -4,317,203 (-29.3%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 175 reqs | -4 (-2.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 55 reqs | -2 (-3.5%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 23,438 ms | -765.5 (-3.2%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,452,071 B | -1,246 (-0.1%) | unchanged |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 3,329.5 stmts | -611 (-15.5%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 18,996,497 B | -12,212,790 (-39.1%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 8,199 stmts | +36 (+0.4%) | unchanged |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |
