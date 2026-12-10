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
| [Epoch 5](epoch-5/TRENDS.md) | active | 5 | `131ae7e9e` -> `f29be1079` | [manifest.json](epoch-5/manifest.json) |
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

## Epoch 5 Scorecard (`000-baseline` -> `004-client-read-models`)

Baseline `131ae7e9e` -> Latest `f29be1079` (5 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 17 phases | -1 (-5.6%) | improved |
| Wire | Canary requests | 212 reqs | 202 reqs | -10 (-4.7%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,047,441 B | -1,594 (-0.1%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,386,963 B | -84,954 (-5.8%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 109,761 B | -19,114 (-14.8%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 9 reads | -2 (-18.2%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,499 stmts | -441 (-1.6%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,948 stmts | -327 (-1.5%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,896 stmts | -45 (-0.3%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,214 repeats | -4 (-0.3%) | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 73,750 stmts | -8,401 (-10.2%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,028 stmts | -824 (-8.4%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 15,534.7 ms | -327.4 (-2.1%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 52.1 ms | -1.2 (-2.3%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 3,953 reqs | -119 (-2.9%) | improved |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 96,843 stmts | -2,888 (-2.9%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,324 repeats | -64 (-1.2%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 218,665 stmts | -10,943 (-4.8%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,927 B | +2 (+0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 95 stmts | -4 (-4%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,653 B | -8 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,963,283 B | -75,850 (-1.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23.5 reqs | +0.5 (+2.2%) | REGRESSED |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | 0 | unchanged |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,600.5 ms | -330.5 (-3.7%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,724.5 B | +89.5 (+0%) | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 410.5 stmts | -548 (-57.2%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,790,737.5 B | -562,612.5 (-6.7%) | improved |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,404 stmts | -280 (-4.2%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | #3838 | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
| `002-api-projection-set-loads` | checkpoint | `9124bcd07` | #3839 | — | Claude Fable 5.2 (low) | Writer-projection and pull reads as set loads | 7 improved, 8 regressed, 3 tradeoffs |
| `003-device-chain-reads` | checkpoint | `464f440a2` | #3841 | — | Claude Fable 5.2 (low) | Sign-in probes its device chain head | 7 improved, 1 regressed, 1 tradeoffs |
| `004-client-read-models` | checkpoint | `f29be1079` | — | — | Claude Fable 5.2 (low) | Client read models and keying reads in one statement | 6 improved, 4 regressed, 2 tradeoffs |
