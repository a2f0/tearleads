# Performance results

Structured longitudinal performance ledger for Tearleads (**Epoch 5**).
Previous ad-hoc Epoch 1 markdown reports were pruned when Epoch 2 began so every
checkpoint is machine-readable JSON with automated improvement, regression, and
cross-dimension tradeoff analysis.

- Manifest: [epoch-5/manifest.json](epoch-5/manifest.json)
- Full trend & tradeoff report: [epoch-5/TRENDS.md](epoch-5/TRENDS.md)
- Raw captures remain private under `.test_files/performance/`.
- One [measurement sweep](../measurement-sweep.md) fills a snapshot.

## Epochs

| Epoch | Status | Checkpoints | Revisions | Manifest |
| --- | --- | ---: | --- | --- |
| [Epoch 5](epoch-5/TRENDS.md) | active | 3 | `131ae7e9e` -> `9124bcd07` | [manifest.json](epoch-5/manifest.json) |
| [Epoch 4](epoch-4/TRENDS.md) | final | 6 | `e32782213` -> `cc08b6a3d` | [manifest.json](epoch-4/manifest.json) |
| [Epoch 3](epoch-3/TRENDS.md) | final | 5 | `200b32be7` -> `8e1d8e757` | [manifest.json](epoch-3/manifest.json) |
| [Epoch 2](epoch-2/TRENDS.md) | final | 8 | `53819b364` -> `a753e3f19` | [manifest.json](epoch-2/manifest.json) |

## Commands

```sh
bun run perf:sweep
bun run perf:epoch record [--epoch <n>] --id <seq-slug> --label '<description>' \
  --agent '<agent>' --effort '<effort>' \
  --sweep .test_files/performance/sweep-<run>.json
bun run perf:epoch analyze --from 000-baseline --to <latest-id>
bun run perf:epoch analyze --from-epoch <n> --to-epoch <m>
bun run perf:epoch annotate --id <seq-slug> --pr <number>
bun run perf:epoch render [--epoch <n>]
```

## Epoch 5 Scorecard (`000-baseline` -> `002-api-projection-set-loads`)

Baseline `131ae7e9e` -> Latest `9124bcd07` (3 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 18 phases | 0 | unchanged |
| Wire | Canary requests | 212 reqs | 210 reqs | -2 (-0.9%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,047,307 B | -1,728 (-0.1%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,447,370 B | -24,547 (-1.7%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 110,465 B | -18,410 (-14.3%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 11 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 27,940 stmts | 27,621 stmts | -319 (-1.1%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,959 stmts | -316 (-1.4%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,892 stmts | -49 (-0.3%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,215 repeats | -3 (-0.2%) | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 79,022 stmts | -3,129 (-3.8%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,806 stmts | -46 (-0.5%) | unchanged |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 15,806 ms | -56.1 (-0.4%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 50.5 ms | -2.8 (-5.3%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 4,093 reqs | +21 (+0.5%) | REGRESSED |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 97,515 stmts | -2,216 (-2.2%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,352 repeats | -36 (-0.7%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 229,810 stmts | +202 (+0.1%) | unchanged |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,929 B | +4 (+0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 99 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,663 B | +2 (+0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,963,171 B | -75,962 (-1.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | 0 | unchanged |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,560.5 ms | -370.5 (-4.1%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,635 B | 0 | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 399.5 stmts | -559 (-58.3%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,782,774.5 B | -570,575.5 (-6.8%) | improved |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,684 stmts | 0 | unchanged |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | #3838 | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
| `002-api-projection-set-loads` | checkpoint | `9124bcd07` | — | — | Claude Fable 5.2 (low) | Writer-projection and pull reads as set loads | 7 improved, 8 regressed, 3 tradeoffs |
