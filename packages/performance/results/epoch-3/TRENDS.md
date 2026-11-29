# Performance Epoch 3: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-29T15:32:53.643Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `73bfa04a6` | — | — | Clean main baseline (73bfa04a6) | Epoch baseline |
| `001-sweep-and-plan-visibility` | checkpoint | `73bfa04a6` | — | — | perf:sweep, raw-statement plan screen, issuer stacks (no product change) | 0 improved, 5 regressed, 0 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `001-sweep-and-plan-visibility`)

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

## Step-by-Step Deltas & Tradeoffs

### `000-baseline` -> `001-sweep-and-plan-visibility`

perf:sweep, raw-statement plan screen, issuer stacks (no product change).
Revisions: `73bfa04a6` -> `73bfa04a6`. Improved: **0**, Regressed: **5**,
Tradeoffs: **0**.

Notes: Tooling only: the product code is the baseline's, so every count delta
here is run-to-run variance, and the metric noise thresholds are now set just
above it. The sweep ran while three other test suites were busy on the
machine, so the two timing rows (SQLite total duration, max lock hold) measure
that load, not a change. perf:plans now explains the raw statement, so the
three hot statements it skipped are planned: two manifest_path sorts and the
parent-lane listing (Materialize; Seq Scan on the empty scratch containers
table, an index scan with enable_seqscan off). The plan rows are visibility,
not a regression.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Client SQLite | Canary SQLite total duration | 11,477.1 ms | 14,774.8 ms | +3,297.7 (+28.7%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 52.2 ms | 129.4 ms | +77.2 (+147.9%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 0 queries | 1 queries | +1 | REGRESSED |
| Plans | Postgres generic Sort plans | 1 queries | 3 queries | +2 (+200%) | REGRESSED |
| Plans | Postgres generic Materialize plans | 0 queries | 1 queries | +1 | REGRESSED |

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,367 | 59 | 3,053 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,109 | 532,309 | 38,579 | 6 | 2,537 | 138 | 5,358 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 9,532 | 526 | 24,305 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 1,037 | 63 | 1,770 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,610 | 80 | 4,092 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,441 | 156 | 5,832 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,821 | 40,653 | 5,459 | 1 | 1,886 | 89 | 3,621 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 3,046 | 126 | 8,813 |
| `PaneRestartRequestVolume` | 36 | 13,768 | 62,427 | 2,165 | 0 | 7,445 | 375 | 23,621 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 295 | 2 | 1,485,232 | 2,990,188 | 7,242 | 408 | 13,784 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,892 | 3,850,912 | 13,119 | 728 | 27,019 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,958 | 3,316,158 | 5,959 | 300 | 13,616 |
| `deviceFirstCatchUp` | 278 | 2 | 2,176,396 | 1,868,960 | 8,483 | 454 | 19,459 |
| `documentPurge` | 406 | 8 | 2,574,585 | 4,307,422 | 10,785 | 628 | 24,368 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,162 | 140 | 3,268 |
| `groupShrinkCarry` | 1,042 | 19 | 4,188,659 | 16,688,049 | 29,091 | 1,998 | 70,902 |
| `multiLinkDocument` | 270 | 6 | 1,373,724 | 3,555,552 | 7,312 | 480 | 17,783 |
| `nestedTree` | 497 | 12 | 2,008,841 | 8,424,779 | 13,771 | 935 | 32,135 |
| `realtimeHints` | 186 | 3 | 1,602,042 | 1,138,353 | 5,823 | 344 | 12,246 |
| `rotationHistory` | 466 | 11 | 1,742,803 | 7,384,396 | 11,593 | 762 | 27,413 |
| `stagedBaseline` | 113 | 3 | 37,029,050 | 73,672,454 | 3,239 | 172 | 6,634 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 2 | 179 | 26 | 389 |
| 10 | 1 | settled | 1 | 296.5 | 17 | 93 |
| 13 | 1 | peer-edited | 8 | 427 | 176 | 746 |
| 100 | 10 | first | 2 | 458 | 51 | 2,580 |
| 100 | 10 | settled | 1 | 159.5 | 26 | 147 |
| 103 | 10 | peer-edited | 8 | 469 | 185 | 845 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 23.5 | 16.3 | 10 | 17 | 115,393 |
| 100 | revalidation | 24.2 | 14.9 | 10 | 17 | 115,393 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 342 | 680 | 1,227 |
| `group-share` | 4 | 3 | 8 | 0 | 342 | 680 | 1,315 |
| `group-shrink` | 1 | 3 | 10 | 1 | 583 | 1,151 | 2,007 |
| `group-shrink` | 4 | 3 | 10 | 1 | 585 | 1,149 | 3,485 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 349 | 553 | 947 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 371 | 568 | 1,636 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 358 | 711 | 1,162 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 360 | 718 | 1,612 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 265 | 571 | 1,033 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 276 | 588 | 1,835 |
| `subtree-move` | 1 | 3 | 5 | 0 | 171 | 399 | 599 |
| `subtree-move` | 4 | 3 | 5 | 0 | 171 | 399 | 1,268 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,366 | 3,269 | 3,911 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 3,291 | 6,157 |
| `roster-vouched-share` | 1 | 3 | 21 | 0 | 597 | 1,048 | 1,357 |
| `roster-vouched-share` | 4 | 3 | 21 | 0 | 612 | 1,077 | 3,329 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 95 | 259 | 147.7 |
| `seed-history` | 5 | no | — | 4 | 95 | 259 | 370.8 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 100 | 464 | 41.6 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 101 | 464 | 355 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,554 | 27.3 |
| `fresh-reader-sync` | 5 | no | — | 30 | 601 | 1,554 | 97.1 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 100 | 568 | 67.5 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 101 | 568 | 1.6 |
