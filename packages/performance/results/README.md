# Performance results

Structured longitudinal performance ledger for Tearleads (**Epoch 2**).
Previous ad-hoc Epoch 1 markdown reports were pruned when Epoch 2 began so every
checkpoint is machine-readable JSON with automated improvement, regression, and
cross-dimension tradeoff analysis.

- Manifest: [epoch-2/manifest.json](epoch-2/manifest.json)
- Full trend & tradeoff report: [epoch-2/TRENDS.md](epoch-2/TRENDS.md)
- Raw captures remain private under `.test_files/performance/`.

## Commands

```sh
bun run perf:epoch record [--epoch <n>] --id <seq-slug> --label '<description>' \
  --canaries .test_files/performance/canaries-<id>.json \
  --inventory .test_files/performance/inventory-<ts>.json \
  --plans .test_files/performance/plans-<id>.json \
  --scenarios .test_files/performance/scenarios-<id>.json
bun run perf:epoch analyze --from 000-baseline --to <latest-id>
bun run perf:epoch analyze --from-epoch <n> --to-epoch <m>
bun run perf:epoch render [--epoch <n>]
```

## Epoch 2 Scorecard (`000-baseline` -> `007-final-sweep`)

Baseline `53819b364` -> Latest `a753e3f19` (8 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 57 tables | 58 tables | +1 (+1.8%) | changed |
| Schema | API Postgres indexes | 183 indexes | 185 indexes | +2 (+1.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 63 tables | 63 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 14 phases | 13 phases | -1 (-7.1%) | improved |
| Wire | Canary requests | 340 reqs | 260 reqs | -80 (-23.5%) | improved |
| Wire | Canary request bytes | 1,609,389 B | 1,607,684 B | -1,705 (-0.1%) | unchanged |
| Wire | Canary response bytes | 1,492,860 B | 1,260,907 B | -231,953 (-15.5%) | improved |
| Wire | Canary redundant response bytes | 198,160 B | 110,912 B | -87,248 (-44%) | improved |
| Wire | Exact-head policy re-reads | 42 reads | 18 reads | -24 (-57.1%) | improved |
| API DB | Canary API SQL statements | 36,878 stmts | 31,414 stmts | -5,464 (-14.8%) | improved |
| API DB | Canary API in-tx statements | 30,788 stmts | 26,410 stmts | -4,378 (-14.2%) | improved |
| API DB | Canary API lock-hold statements | 22,227 stmts | 18,641 stmts | -3,586 (-16.1%) | improved |
| API DB | Canary API pure read repeats | 4,744 repeats | 1,676 repeats | -3,068 (-64.7%) | improved |
| Client SQLite | Canary client SQLite statements | 131,525 stmts | 78,164 stmts | -53,361 (-40.6%) | improved |
| Client SQLite | Canary SQLite tx controls | 32,446 stmts | 9,350 stmts | -23,096 (-71.2%) | improved |
| Client SQLite | Canary SQLite total duration | 13,058.2 ms | 12,344.3 ms | -713.9 (-5.5%) | improved |
| Client SQLite | Canary SQLite max lock hold | 49.4 ms | 71.3 ms | +21.9 (+44.3%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 0 queries | 0 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 1 queries | -2 (-66.7%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 0 queries | -1 (-100%) | improved |
| Scenarios | Bob-and-Alice HTTP requests | 4,975 reqs | 4,336 reqs | -639 (-12.8%) | improved |
| Scenarios | Bob-and-Alice API statements | 122,420 stmts | 118,650 stmts | -3,770 (-3.1%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 14,321 repeats | 7,367 repeats | -6,954 (-48.6%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 486,496 stmts | 268,406 stmts | -218,090 (-44.8%) | improved |
| Reload | Settled reload requests (shared max tier) | 4 reqs | 1 reqs | -3 (-75%) | improved |
| Reload | Settled reload API statements | 62 stmts | 26 stmts | -36 (-58.1%) | improved |
| Reload | Settled reload client SQLite | 481 stmts | 145 stmts | -336 (-69.9%) | improved |
| Realtime | Realtime hub auth statements | 9 stmts | 10 stmts | +1 (+11.1%) | REGRESSED |
| Realtime | Realtime hub auth PG bytes | 1,383,651 B | 115,392 B | -1,268,259 (-91.7%) | improved |
| Rotations | Rotation group-shrink PG statements | 623 stmts | 584 stmts | -39 (-6.3%) | improved |
| Baselines | Baseline first-unlink PG statements | 102 stmts | 100 stmts | -2 (-2%) | improved |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `53819b364` | — | #3263, #3289, #3291, #3342, #3353, #3396 | Main baseline (53819b364) | Epoch baseline |
| `001-server-counts-parent-lanes` | checkpoint | `d7e01be58` | — | #3342 | Server update counts & parent-lane batch (#3342) | 12 improved, 2 regressed, 8 tradeoffs |
| `002-realtime-subtree-interest` | checkpoint | `0aa3ec975` | — | #3353 | Subtree-root realtime interest & hub caps (#3353) | 10 improved, 0 regressed, 0 tradeoffs |
| `003-loro-stale-recreation-rebase` | checkpoint | `d74895157` | — | #3263 | Preserved peer ownership, owner allow-restore, pull-only park, multi-segment recovery, causal closure (#3263) | 0 improved, 7 regressed, 0 tradeoffs |
| `004-api-repeats-plans` | checkpoint | `da79619ff` | — | #3396 | PR #7 (#3396 Leads 1 & 4): API tx memo and PG plans | 7 improved, 2 regressed, 3 tradeoffs |
| `005-wire-compactness` | checkpoint | `45ce6bb0a` | — | #3396 | PR #8 (#3396 Lead 2): wire compactness, authored KEK citations, held history & read-path policy warmers | 10 improved, 0 regressed, 0 tradeoffs |
| `006-client-sqlite-batching` | checkpoint | `8d1c45878` | — | #3396 | PR #9 (#3396 Lead 3): immutable SQLite read caches and warm prefix reuse | 4 improved, 4 regressed, 1 tradeoffs |
| `007-final-sweep` | final | `a753e3f19` | — | #3263, #3289, #3291, #3342, #3353, #3396 | Epoch 2 Pass 1 Final Sweep (all 8 suites) | 6 improved, 2 regressed, 2 tradeoffs |
