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

## Epoch 3 Scorecard (`000-baseline` -> `004-final`)

Baseline `200b32be7` -> Latest `8e1d8e757` (5 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 66 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 21 phases | 15 phases | -6 (-28.6%) | improved |
| Wire | Canary requests | 251 reqs | 251 reqs | 0 | unchanged |
| Wire | Canary request bytes | 1,604,513 B | 1,605,449 B | +936 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,289,682 B | 1,269,879 B | -19,803 (-1.5%) | improved |
| Wire | Canary redundant response bytes | 113,478 B | 113,157 B | -321 (-0.3%) | unchanged |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 30,908 stmts | 28,970 stmts | -1,938 (-6.3%) | improved |
| API DB | Canary API in-tx statements | 25,713 stmts | 23,834 stmts | -1,879 (-7.3%) | improved |
| API DB | Canary API lock-hold statements | 18,160 stmts | 16,304 stmts | -1,856 (-10.2%) | improved |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,463 repeats | -150 (-9.3%) | improved |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 73,263 stmts | -7,142 (-8.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,156 stmts | -530 (-5.5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 11,250.9 ms | -1,287.6 (-10.3%) | improved |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 48.4 ms | -22.8 (-32%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,316 reqs | -6 (-0.1%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 114,452 stmts | -3,943 (-3.3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 6,952 repeats | -364 (-5%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 238,758 stmts | -29,895 (-11.1%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 71,238 B | 23,899 B | -47,339 (-66.5%) | improved |
| Reload | Settled reload PG bytes returned | 587,356 B | 574,411 B | -12,945 (-2.2%) | improved |
| Reload | Settled reload API statements | 61 stmts | 49 stmts | -12 (-19.7%) | improved |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,392 B | -1 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 573 stmts | -11 (-1.9%) | improved |
| Rotations | Rotation fresh-reader requests | 57 reqs | 57 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 14,219,925 B | 14,220,291 B | +366 (+0%) | unchanged |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 99 stmts | -2 (-2%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |
| `001-client-sqlite-set-reads` | checkpoint | `d7d0adf0d` | #3470 | — | Client SQLite set reads and no-op skips | 5 improved, 0 regressed, 0 tradeoffs |
| `002-heads-only-document-probe` | checkpoint | `2b1dc380b` | #3472 | — | Heads-only rows for the launch document probe | 4 improved, 2 regressed, 2 tradeoffs |
| `003-api-create-read-backs` | checkpoint | `73daed494` | #3478 | — | API create and registration read-backs | 9 improved, 2 regressed, 1 tradeoffs |
| `004-final` | final | `8e1d8e757` | #3481 | — | Epoch 3 final sweep | 3 improved, 0 regressed, 0 tradeoffs |
