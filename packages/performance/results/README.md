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
| [Epoch 4](epoch-4/TRENDS.md) | active | 1 | `e32782213` -> `e32782213` | [manifest.json](epoch-4/manifest.json) |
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

## Epoch 4 Scorecard (`000-baseline` -> `000-baseline`)

Baseline `e32782213` -> Latest `e32782213` (1 checkpoint recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | — | baseline |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | — | baseline |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | — | baseline |
| Schema | Client SQLite tables | 66 tables | 66 tables | — | baseline |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | — | baseline |
| Schema | Drifted canary ceilings | 15 phases | 15 phases | — | baseline |
| Wire | Canary requests | 251 reqs | 251 reqs | — | baseline |
| Wire | Canary request bytes | 1,605,700 B | 1,605,700 B | — | baseline |
| Wire | Canary response bytes | 1,269,288 B | 1,269,288 B | — | baseline |
| Wire | Canary redundant response bytes | 113,092 B | 113,092 B | — | baseline |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | — | baseline |
| API DB | Canary API SQL statements | 29,025 stmts | 29,025 stmts | — | baseline |
| API DB | Canary API in-tx statements | 23,862 stmts | 23,862 stmts | — | baseline |
| API DB | Canary API lock-hold statements | 16,304 stmts | 16,304 stmts | — | baseline |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,464 repeats | — | baseline |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 73,611 stmts | — | baseline |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 9,182 stmts | — | baseline |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 12,231.4 ms | — | baseline |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 50.8 ms | — | baseline |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | — | baseline |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | — | baseline |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | — | baseline |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 4,464 reqs | — | baseline |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 118,111 stmts | — | baseline |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 7,232 repeats | — | baseline |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 243,619 stmts | — | baseline |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | — | baseline |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | — | baseline |
| Reload | Settled reload PG bytes returned | 574,385 B | 574,385 B | — | baseline |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | — | baseline |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | — | baseline |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | — | baseline |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 115,391 B | — | baseline |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 573 stmts | — | baseline |
| Rotations | Rotation fresh-reader requests | 60 reqs | 60 reqs | — | baseline |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 14,750,997 B | — | baseline |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 99 stmts | — | baseline |
| Hydration | Cold folder pull requests | 179 reqs | 179 reqs | — | baseline |
| Hydration | Cold folder pull serial requests | 57 reqs | 57 reqs | — | baseline |
| Hydration | Cold folder pull wall time (300ms RTT) | 24,203.5 ms | 24,203.5 ms | — | baseline |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,453,317 B | — | baseline |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 3,940.5 stmts | — | baseline |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 31,209,287 B | — | baseline |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 8,163 stmts | — | baseline |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
