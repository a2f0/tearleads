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
| [Epoch 3](epoch-3/TRENDS.md) | active | 2 | `73bfa04a6` -> `73bfa04a6` | [manifest.json](epoch-3/manifest.json) |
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

## Epoch 3 Scorecard (`000-baseline` -> `001-sweep-and-plan-visibility`)

Baseline `73bfa04a6` -> Latest `73bfa04a6` (2 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 66 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 21 phases | 21 phases | 0 | unchanged |
| Wire | Canary requests | 251 reqs | 251 reqs | 0 | unchanged |
| Wire | Canary request bytes | 1,604,513 B | 1,604,513 B | 0 | unchanged |
| Wire | Canary response bytes | 1,289,682 B | 1,289,682 B | 0 | unchanged |
| Wire | Canary redundant response bytes | 113,478 B | 113,478 B | 0 | unchanged |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 30,860 stmts | 30,901 stmts | +41 (+0.1%) | unchanged |
| API DB | Canary API in-tx statements | 25,675 stmts | 25,685 stmts | +10 (+0%) | unchanged |
| API DB | Canary API lock-hold statements | 18,160 stmts | 18,160 stmts | 0 | unchanged |
| API DB | Canary API pure read repeats | 1,612 repeats | 1,612 repeats | 0 | unchanged |
| Client SQLite | Canary client SQLite statements | 80,068 stmts | 80,465 stmts | +397 (+0.5%) | unchanged |
| Client SQLite | Canary SQLite tx controls | 9,630 stmts | 9,678 stmts | +48 (+0.5%) | unchanged |
| Client SQLite | Canary SQLite total duration | 11,477.1 ms | 14,774.8 ms | +3,297.7 (+28.7%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 52.2 ms | 129.4 ms | +77.2 (+147.9%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 0 queries | 1 queries | +1 | REGRESSED |
| Plans | Postgres generic Sort plans | 1 queries | 3 queries | +2 (+200%) | REGRESSED |
| Plans | Postgres generic Materialize plans | 0 queries | 1 queries | +1 | REGRESSED |
| Scenarios | Bob-and-Alice HTTP requests | 4,318 reqs | 4,328 reqs | +10 (+0.2%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,374 stmts | 118,579 stmts | +205 (+0.2%) | unchanged |
| Scenarios | Bob-and-Alice pure read repeats | 7,320 repeats | 7,349 repeats | +29 (+0.4%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 268,516 stmts | 268,627 stmts | +111 (+0%) | unchanged |
| Reload | Settled reload requests (shared max tier) | 1 reqs | 1 reqs | 0 | unchanged |
| Reload | Settled reload API statements | 26 stmts | 26 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 147 stmts | 147 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,393 B | 0 | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 585 stmts | +1 (+0.2%) | unchanged |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 101 stmts | 0 | unchanged |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `73bfa04a6` | — | — | Clean main baseline (73bfa04a6) | Epoch baseline |
| `001-sweep-and-plan-visibility` | checkpoint | `73bfa04a6` | — | — | perf:sweep, raw-statement plan screen, issuer stacks (no product change) | 0 improved, 5 regressed, 0 tradeoffs |
