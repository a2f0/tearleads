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
| [Epoch 5](epoch-5/TRENDS.md) | active | 1 | `131ae7e9e` -> `131ae7e9e` | [manifest.json](epoch-5/manifest.json) |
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

## Epoch 5 Scorecard (`000-baseline` -> `000-baseline`)

Baseline `131ae7e9e` -> Latest `131ae7e9e` (1 checkpoint recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | — | baseline |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | — | baseline |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | — | baseline |
| Schema | Client SQLite tables | 67 tables | 67 tables | — | baseline |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | — | baseline |
| Schema | Drifted canary ceilings | 18 phases | 18 phases | — | baseline |
| Wire | Canary requests | 212 reqs | 212 reqs | — | baseline |
| Wire | Canary request bytes | 2,049,035 B | 2,049,035 B | — | baseline |
| Wire | Canary response bytes | 1,471,917 B | 1,471,917 B | — | baseline |
| Wire | Canary redundant response bytes | 128,875 B | 128,875 B | — | baseline |
| Wire | Exact-head policy re-reads | 11 reads | 11 reads | — | baseline |
| API DB | Canary API SQL statements | 27,940 stmts | 27,940 stmts | — | baseline |
| API DB | Canary API in-tx statements | 22,275 stmts | 22,275 stmts | — | baseline |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,941 stmts | — | baseline |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,218 repeats | — | baseline |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 82,151 stmts | — | baseline |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,852 stmts | — | baseline |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 15,862.1 ms | — | baseline |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 53.3 ms | — | baseline |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | — | baseline |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | — | baseline |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | — | baseline |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 4,072 reqs | — | baseline |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 99,731 stmts | — | baseline |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,388 repeats | — | baseline |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 229,608 stmts | — | baseline |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | — | baseline |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | — | baseline |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,925 B | — | baseline |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | — | baseline |
| Reload | Settled reload client SQLite | 99 stmts | 99 stmts | — | baseline |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | — | baseline |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,661 B | — | baseline |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | — | baseline |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | — | baseline |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 7,039,133 B | — | baseline |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | — | baseline |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | — | baseline |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | — | baseline |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,931 ms | — | baseline |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,635 B | — | baseline |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 958.5 stmts | — | baseline |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 8,353,350 B | — | baseline |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,684 stmts | — | baseline |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
