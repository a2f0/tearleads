# Performance Epoch 5: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-12-10T14:27:44.597Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |

## Cumulative Scorecard (`000-baseline` -> `000-baseline`)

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

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,222 | 36 | 2,802 |
| `DualPaneProvider.groupsRequestVolume` | 61 | 881,690 | 622,976 | 24,771 | 2 | 2,157 | 105 | 5,171 |
| `DualPaneProvider.sharing` | 34 | 137,224 | 406,086 | 52,062 | 2 | 8,341 | 410 | 23,754 |
| `ExplorerUploadRequestVolume` | 4 | 54,449 | 2,096 | 384 | 0 | 998 | 53 | 1,882 |
| `FolderMutationRequestVolume` | 20 | 142,675 | 41,705 | 23,239 | 5 | 1,460 | 59 | 3,687 |
| `GroupMutationRequestVolume` | 27 | 172,310 | 237,766 | 19,058 | 2 | 2,270 | 129 | 5,489 |
| `OrganizationBootstrapRequestVolume` | 21 | 640,323 | 58,885 | 5,394 | 0 | 1,760 | 87 | 3,741 |
| `PaneReconnectRequestVolume` | 11 | 5,005 | 60,453 | 1,482 | 0 | 2,709 | 80 | 9,428 |
| `PaneRestartRequestVolume` | 34 | 15,359 | 41,950 | 2,485 | 0 | 7,023 | 259 | 26,197 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 347 | 2 | 2,692,384 | 4,202,907 | 7,913 | 406 | 15,321 |
| `billingPurgeRecovery` | 461 | 5 | 6,152,101 | 5,666,665 | 11,357 | 563 | 25,561 |
| `concurrentFirstWriters` | 249 | 3 | 1,588,497 | 4,222,087 | 5,117 | 194 | 12,348 |
| `deviceFirstCatchUp` | 270 | 2 | 2,881,562 | 2,505,169 | 7,271 | 319 | 16,000 |
| `documentPurge` | 396 | 6 | 3,481,443 | 5,507,104 | 9,446 | 453 | 21,713 |
| `firstMemberAdd` | 54 | 0 | 983,118 | 525,458 | 2,027 | 120 | 2,956 |
| `groupShrinkCarry` | 950 | 18 | 5,487,349 | 18,008,058 | 23,878 | 1,479 | 59,702 |
| `multiLinkDocument` | 259 | 3 | 1,790,638 | 4,204,887 | 6,528 | 368 | 15,322 |
| `nestedTree` | 456 | 11 | 2,632,250 | 8,739,891 | 11,146 | 688 | 26,902 |
| `realtimeHints` | 188 | 3 | 2,119,127 | 1,467,375 | 5,187 | 260 | 10,157 |
| `rotationHistory` | 442 | 9 | 2,314,034 | 8,619,731 | 9,861 | 538 | 23,626 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 215 | 39 | 372 | 10,105 | 268,660 |
| 10 | 1 | settled | 2 | 166 | 31 | 80 | 4,674 | 198,323 |
| 13 | 1 | peer-edited | 10 | 532 | 224 | 748 | 97,832 | 1,044,551 |
| 100 | 10 | first | 3 | 557 | 65 | 2,472 | 71,298 | 531,072 |
| 100 | 10 | settled | 2 | 229.5 | 49 | 99 | 23,899 | 342,925 |
| 103 | 10 | peer-edited | 10 | 497 | 242 | 812 | 117,074 | 1,189,175 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 18.3 | 7.8 | 10 | 17 | 76,661 |
| 100 | revalidation | 17.9 | 7 | 10 | 17 | 76,661 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 332 | 1,605,278 | 563 | 911 |
| `group-share` | 4 | 3 | 8 | 0 | 332 | 1,605,354 | 563 | 957 |
| `group-shrink` | 1 | 3 | 12 | 1 | 574 | 3,149,567 | 905 | 1,122 |
| `group-shrink` | 4 | 3 | 12 | 1 | 575 | 3,531,261 | 903 | 1,347 |
| `stale-writer-repair` | 1 | 3 | 12 | 1 | 292 | 2,155,335 | 433 | 501 |
| `stale-writer-repair` | 4 | 3 | 12 | 1 | 316 | 3,332,274 | 448 | 744 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,415,806 | 556 | 761 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,647,502 | 563 | 827 |
| `grantee-subtree-repair` | 1 | 3 | 9 | 1 | 235 | 1,891,006 | 498 | 701 |
| `grantee-subtree-repair` | 4 | 3 | 9 | 1 | 245 | 2,599,968 | 515 | 932 |
| `subtree-move` | 1 | 3 | 6 | 0 | 164 | 1,228,128 | 300 | 431 |
| `subtree-move` | 4 | 3 | 6 | 0 | 164 | 1,537,684 | 300 | 562 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 730 | 5,757,504 | 2,651 | 1,936 |
| `fresh-reader-hydration` | 4 | 3 | 29 | 0 | 748 | 7,039,133 | 2,666 | 2,245 |
| `roster-vouched-share` | 1 | 3 | 10 | 0 | 179 | 855,047 | 290 | 286 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 178 | 854,745 | 290 | 295 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 85 | 220 | 142.8 |
| `seed-history` | 5 | no | — | 4 | 85 | 220 | 400.5 |
| `first-unlink-rotate` | 1 | no | keyring | 2 | 56 | 216 | 1 |
| `first-unlink-rotate` | 5 | no | keyring | 2 | 56 | 216 | 0.3 |
| `fresh-reader-sync` | 1 | no | — | 15 | 293 | 1,279 | 47.7 |
| `fresh-reader-sync` | 5 | no | — | 15 | 293 | 1,279 | 48.2 |
| `second-unlink-rotate` | 1 | no | keyring | 2 | 56 | 213 | 0 |
| `second-unlink-rotate` | 5 | no | keyring | 2 | 56 | 213 | 0 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 18 | 8,931 | 6,878 | 398.5 | 2,590,635 | 958.5 | 8,353,350 | 6,684 |
