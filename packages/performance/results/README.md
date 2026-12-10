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
| [Epoch 5](epoch-5/TRENDS.md) | active | 7 | `131ae7e9e` -> `624004483` | [manifest.json](epoch-5/manifest.json) |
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

## Epoch 5 Scorecard (`000-baseline` -> `006-memberships-revision`)

Baseline `131ae7e9e` -> Latest `624004483` (7 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 17 phases | -1 (-5.6%) | improved |
| Wire | Canary requests | 212 reqs | 201 reqs | -11 (-5.2%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,049,169 B | +134 (+0%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,411,589 B | -60,328 (-4.1%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 128,043 B | -832 (-0.6%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 8 reads | -3 (-27.3%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,628 stmts | -312 (-1.1%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 22,075 stmts | -200 (-0.9%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,932 stmts | -9 (-0.1%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,218 repeats | 0 | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 74,081 stmts | -8,070 (-9.8%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,066 stmts | -786 (-8%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 14,586.7 ms | -1,275.4 (-8%) | improved |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 55.6 ms | +2.3 (+4.3%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 3,946 reqs | -126 (-3.1%) | improved |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 96,808 stmts | -2,923 (-2.9%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,329 repeats | -59 (-1.1%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 218,653 stmts | -10,955 (-4.8%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,924 B | -1 (0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 95 stmts | -4 (-4%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,663 B | +2 (+0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 30 reqs | +1 (+3.4%) | REGRESSED |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,985,512 B | — | n/a |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 17 reqs | -1 (-5.6%) | improved |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,430 ms | -501 (-5.6%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,850 B | +215 (+0%) | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 398.5 stmts | -560 (-58.4%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,782,776 B | -570,574 (-6.8%) | improved |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,404 stmts | -280 (-4.2%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | #3838 | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
| `002-api-projection-set-loads` | checkpoint | `9124bcd07` | #3839 | — | Claude Fable 5.2 (low) | Writer-projection and pull reads as set loads | 7 improved, 8 regressed, 3 tradeoffs |
| `003-device-chain-reads` | checkpoint | `464f440a2` | #3841 | — | Claude Fable 5.2 (low) | Sign-in probes its device chain head | 7 improved, 1 regressed, 1 tradeoffs |
| `004-client-read-models` | checkpoint | `f29be1079` | #3843 | — | Claude Fable 5.2 (low) | Client read models and keying reads in one statement | 6 improved, 4 regressed, 2 tradeoffs |
| `005-device-chain-progress` | checkpoint | `e1a8a7395` | #3844 | — | Claude Fable 5.2 (low) | New installs read chain and keys together; chains stored | 4 improved, 6 regressed, 3 tradeoffs |
| `006-memberships-revision` | checkpoint | `624004483` | #3845 | — | Claude Fable 5.2 (low) | Unchanged reconnects skip the memberships read | 2 improved, 1 regressed, 1 tradeoffs |
