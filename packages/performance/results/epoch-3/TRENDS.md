# Performance Epoch 3: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-29T18:29:52.344Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |

## Cumulative Scorecard (`000-baseline` -> `000-baseline`)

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

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,367 | 59 | 3,051 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,109 | 532,309 | 38,579 | 6 | 2,536 | 139 | 5,351 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 9,506 | 526 | 24,130 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 1,037 | 63 | 1,773 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,608 | 80 | 4,087 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,441 | 156 | 5,832 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,821 | 40,653 | 5,459 | 1 | 1,886 | 89 | 3,600 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 3,051 | 126 | 8,828 |
| `PaneRestartRequestVolume` | 36 | 13,768 | 62,427 | 2,165 | 0 | 7,476 | 375 | 23,753 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 293 | 2 | 1,485,232 | 2,954,522 | 7,214 | 408 | 13,808 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,916 | 3,850,911 | 13,119 | 728 | 26,965 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,950 | 3,316,156 | 5,959 | 300 | 13,682 |
| `deviceFirstCatchUp` | 277 | 2 | 2,176,012 | 1,877,158 | 8,460 | 452 | 19,398 |
| `documentPurge` | 406 | 8 | 2,574,573 | 4,307,422 | 10,785 | 628 | 24,386 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,162 | 140 | 3,268 |
| `groupShrinkCarry` | 1,039 | 19 | 4,166,868 | 16,460,571 | 28,994 | 1,981 | 70,847 |
| `multiLinkDocument` | 270 | 6 | 1,373,728 | 3,555,556 | 7,312 | 480 | 17,783 |
| `nestedTree` | 496 | 13 | 2,004,846 | 8,144,327 | 13,709 | 919 | 32,253 |
| `realtimeHints` | 187 | 3 | 1,602,426 | 1,138,650 | 5,849 | 346 | 12,225 |
| `rotationHistory` | 466 | 11 | 1,742,695 | 7,384,318 | 11,593 | 762 | 27,402 |
| `stagedBaseline` | 113 | 3 | 37,029,010 | 73,672,446 | 3,239 | 172 | 6,636 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 285 | 41 | 392 | 11,227 |
| 10 | 1 | settled | 2 | 182 | 34 | 97 | 10,442 |
| 13 | 1 | peer-edited | 12 | 507 | 271 | 826 | 82,413 |
| 100 | 10 | first | 3 | 551 | 68 | 2,585 | 78,212 |
| 100 | 10 | settled | 2 | 272.5 | 61 | 161 | 71,238 |
| 103 | 10 | peer-edited | 12 | 544 | 298 | 935 | 143,226 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 18 | 9.5 | 10 | 17 | 115,393 |
| 100 | revalidation | 17.1 | 7.4 | 10 | 17 | 115,393 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 342 | 680 | 1,126 |
| `group-share` | 4 | 3 | 8 | 0 | 342 | 680 | 1,090 |
| `group-shrink` | 1 | 3 | 10 | 1 | 583 | 1,151 | 1,541 |
| `group-shrink` | 4 | 3 | 10 | 1 | 584 | 1,149 | 1,553 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 349 | 562 | 755 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 371 | 577 | 912 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 358 | 711 | 947 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 360 | 718 | 991 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 265 | 571 | 746 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 275 | 588 | 940 |
| `subtree-move` | 1 | 3 | 5 | 0 | 171 | 399 | 495 |
| `subtree-move` | 4 | 3 | 5 | 0 | 171 | 399 | 619 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,366 | 3,269 | 2,812 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 3,291 | 3,038 |
| `roster-vouched-share` | 1 | 3 | 21 | 0 | 593 | 1,048 | 1,184 |
| `roster-vouched-share` | 4 | 3 | 20 | 0 | 599 | 1,015 | 1,253 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 95 | 259 | 157 |
| `seed-history` | 5 | no | — | 4 | 95 | 259 | 213.2 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 100 | 464 | 55.6 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 101 | 464 | 380.7 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,554 | 238.5 |
| `fresh-reader-sync` | 5 | no | — | 30 | 601 | 1,554 | 166.3 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 100 | 568 | 51.2 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 101 | 568 | 207.1 |
