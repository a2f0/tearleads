# Performance Epoch 4: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-30T21:28:04.112Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |

## Cumulative Scorecard (`000-baseline` -> `000-baseline`)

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
| Hydration | Cold folder pull wall time | 24,203.5 ms | 24,203.5 ms | — | baseline |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,453,317 B | — | baseline |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 3,940.5 stmts | — | baseline |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 31,209,287 B | — | baseline |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 8,163 stmts | — | baseline |

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,294 | 51 | 2,750 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,328 | 531,694 | 38,514 | 6 | 2,408 | 125 | 4,824 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,193 | 32,107 | 2 | 9,014 | 485 | 22,465 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 976 | 57 | 1,642 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,531 | 72 | 3,543 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,303 | 146 | 5,154 |
| `OrganizationBootstrapRequestVolume` | 21 | 486,024 | 40,014 | 5,394 | 1 | 1,728 | 75 | 3,287 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 2,892 | 115 | 8,102 |
| `PaneRestartRequestVolume` | 36 | 14,533 | 43,263 | 1,909 | 0 | 6,879 | 338 | 21,844 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 300 | 2 | 1,488,688 | 2,957,194 | 7,172 | 398 | 12,731 |
| `billingPurgeRecovery` | 484 | 11 | 4,357,580 | 3,854,486 | 12,831 | 697 | 24,560 |
| `concurrentFirstWriters` | 267 | 3 | 1,183,691 | 3,371,521 | 6,101 | 300 | 12,800 |
| `deviceFirstCatchUp` | 279 | 2 | 2,176,882 | 1,874,239 | 8,099 | 416 | 17,841 |
| `documentPurge` | 420 | 8 | 2,579,969 | 4,311,580 | 10,672 | 608 | 22,627 |
| `firstMemberAdd` | 51 | 0 | 760,381 | 349,663 | 2,073 | 132 | 3,024 |
| `groupShrinkCarry` | 1,086 | 19 | 4,181,840 | 16,526,325 | 29,480 | 2,020 | 63,357 |
| `multiLinkDocument` | 277 | 6 | 1,375,924 | 3,571,949 | 7,358 | 488 | 16,034 |
| `nestedTree` | 510 | 13 | 1,991,746 | 8,066,879 | 13,700 | 911 | 28,665 |
| `realtimeHints` | 189 | 3 | 1,602,937 | 1,139,408 | 5,596 | 318 | 11,051 |
| `rotationHistory` | 485 | 11 | 1,749,991 | 7,389,961 | 11,828 | 779 | 25,024 |
| `stagedBaseline` | 116 | 3 | 37,030,202 | 73,673,345 | 3,201 | 165 | 5,905 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 270 | 39 | 392 | 10,078 | 377,385 |
| 10 | 1 | settled | 2 | 168.5 | 31 | 97 | 4,674 | 314,395 |
| 13 | 1 | peer-edited | 12 | 501 | 268 | 775 | 75,256 | 1,582,832 |
| 100 | 10 | first | 3 | 561 | 65 | 2,561 | 71,055 | 651,324 |
| 100 | 10 | settled | 2 | 266 | 49 | 161 | 23,899 | 574,385 |
| 103 | 10 | peer-edited | 12 | 572 | 286 | 884 | 94,498 | 1,842,833 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 19.8 | 5.8 | 10 | 17 | 115,391 |
| 100 | revalidation | 18.9 | 6.1 | 10 | 17 | 115,391 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 335 | 2,428,948 | 584 | 1,603 |
| `group-share` | 4 | 3 | 8 | 0 | 335 | 2,428,524 | 578 | 1,169 |
| `group-shrink` | 1 | 3 | 10 | 1 | 572 | 4,641,872 | 934 | 1,339 |
| `group-shrink` | 4 | 3 | 10 | 1 | 573 | 5,013,125 | 932 | 1,560 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 347 | 3,171,387 | 487 | 663 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 369 | 4,215,275 | 502 | 894 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 354 | 3,518,667 | 566 | 818 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 356 | 3,745,375 | 573 | 939 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 262 | 2,521,309 | 483 | 701 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 272 | 3,218,825 | 500 | 903 |
| `subtree-move` | 1 | 3 | 5 | 0 | 170 | 1,517,316 | 330 | 451 |
| `subtree-move` | 4 | 3 | 5 | 0 | 170 | 1,818,540 | 330 | 501 |
| `fresh-reader-hydration` | 1 | 3 | 60 | 0 | 1,463 | 12,961,749 | 2,842 | 2,142 |
| `fresh-reader-hydration` | 4 | 3 | 60 | 0 | 1,466 | 14,750,997 | 2,924 | 2,405 |
| `roster-vouched-share` | 1 | 3 | 24 | 0 | 651 | 4,696,089 | 827 | 789 |
| `roster-vouched-share` | 4 | 3 | 23 | 0 | 648 | 5,266,789 | 780 | 805 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 90 | 224 | 133.8 |
| `seed-history` | 5 | no | — | 4 | 90 | 224 | 318.8 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 98 | 372 | 25.8 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 99 | 372 | 659.1 |
| `fresh-reader-sync` | 1 | no | — | 33 | 681 | 1,457 | 16.2 |
| `fresh-reader-sync` | 5 | no | — | 33 | 681 | 1,457 | 39.5 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 98 | 456 | 22 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 99 | 456 | 45.8 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 179 | 57 | 24,203.5 | 11,564 | 11,955 | 2,453,317 | 3,940.5 | 31,209,287 | 8,163 |
