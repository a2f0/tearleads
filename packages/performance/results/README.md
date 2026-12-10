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
| [Epoch 5](epoch-5/TRENDS.md) | active | 2 | `131ae7e9e` -> `65c2e7294` | [manifest.json](epoch-5/manifest.json) |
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

## Epoch 5 Scorecard (`000-baseline` -> `001-index-pass-state`)

Baseline `131ae7e9e` -> Latest `65c2e7294` (2 checkpoints recorded).

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 18 phases | 0 | unchanged |
| Wire | Canary requests | 212 reqs | 205 reqs | -7 (-3.3%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,044,769 B | -4,266 (-0.2%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,406,570 B | -65,347 (-4.4%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 88,459 B | -40,416 (-31.4%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 10 reads | -1 (-9.1%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,389 stmts | -551 (-2%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,724 stmts | -551 (-2.5%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,717 stmts | -224 (-1.4%) | improved |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,219 repeats | +1 (+0.1%) | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 78,665 stmts | -3,486 (-4.2%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,698 stmts | -154 (-1.6%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 27,994.2 ms | +12,132.1 (+76.5%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 101.6 ms | +48.3 (+90.6%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 4,111 reqs | +39 (+1%) | REGRESSED |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 100,369 stmts | +638 (+0.6%) | REGRESSED |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,408 repeats | +20 (+0.4%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 229,621 stmts | +13 (+0%) | unchanged |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,929 B | +4 (+0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 99 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,661 B | 0 | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 7,049,717 B | +10,584 (+0.2%) | REGRESSED |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | 0 | unchanged |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,733.5 ms | -197.5 (-2.2%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,635 B | 0 | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 958.5 stmts | 0 | unchanged |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 8,353,193 B | -157 (0%) | unchanged |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,684 stmts | 0 | unchanged |

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | — | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
