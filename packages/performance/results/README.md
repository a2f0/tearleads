# Performance results

Structured longitudinal performance ledger for Tearleads (**Epoch 3**).
Previous ad-hoc Epoch 1 markdown reports were pruned when Epoch 2 began so every
checkpoint is machine-readable JSON with automated improvement, regression, and
cross-dimension tradeoff analysis.

- Manifest: [epoch-3/manifest.json](epoch-3/manifest.json)
- Full trend & tradeoff report: [epoch-3/TRENDS.md](epoch-3/TRENDS.md)
- Raw captures remain private under `.test_files/performance/`.
- One [measurement sweep](../measurement-sweep.md) fills a snapshot.

## Epochs

| Epoch | Status | Checkpoints | Revisions | Manifest |
| --- | --- | ---: | --- | --- |
| [Epoch 3](epoch-3/TRENDS.md) | active | 1 | `200b32be7` -> `200b32be7` | [manifest.json](epoch-3/manifest.json) |
| [Epoch 2](epoch-2/TRENDS.md) | final | 8 | `53819b364` -> `a753e3f19` | [manifest.json](epoch-2/manifest.json) |

## Commands

```sh
bun run perf:sweep
bun run perf:epoch record [--epoch <n>] --id <seq-slug> --label '<description>' \
  --sweep .test_files/performance/sweep-<run>.json
bun run perf:epoch analyze --from 000-baseline --to <latest-id>
bun run perf:epoch analyze --from-epoch <n> --to-epoch <m>
bun run perf:epoch render [--epoch <n>]
```

## Epoch 3 Scorecard (`000-baseline` -> `000-baseline`)

Baseline `200b32be7` -> Latest `200b32be7` (1 checkpoint recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | — | baseline |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | — | baseline |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | — | baseline |
| Schema | Client SQLite tables | 66 tables | 66 tables | — | baseline |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | — | baseline |
| Schema | Drifted canary ceilings | 21 phases | 21 phases | — | baseline |
| Wire | Canary requests | 251 reqs | 251 reqs | — | baseline |
| Wire | Canary request bytes | 1,604,513 B | 1,604,513 B | — | baseline |
| Wire | Canary response bytes | 1,289,682 B | 1,289,682 B | — | baseline |
| Wire | Canary redundant response bytes | 113,478 B | 113,478 B | — | baseline |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | — | baseline |
| API DB | Canary API SQL statements | 30,908 stmts | 30,908 stmts | — | baseline |
| API DB | Canary API in-tx statements | 25,713 stmts | 25,713 stmts | — | baseline |
| API DB | Canary API lock-hold statements | 18,160 stmts | 18,160 stmts | — | baseline |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,613 repeats | — | baseline |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 80,405 stmts | — | baseline |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,686 stmts | — | baseline |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 12,538.5 ms | — | baseline |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 71.2 ms | — | baseline |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | — | baseline |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | — | baseline |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | — | baseline |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,322 reqs | — | baseline |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 118,395 stmts | — | baseline |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 7,316 repeats | — | baseline |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 268,653 stmts | — | baseline |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | — | baseline |
| Reload | Settled reload response bytes | 71,238 B | 71,238 B | — | baseline |
| Reload | Settled reload API statements | 61 stmts | 61 stmts | — | baseline |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | — | baseline |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | — | baseline |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,393 B | — | baseline |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 584 stmts | — | baseline |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 101 stmts | — | baseline |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |
