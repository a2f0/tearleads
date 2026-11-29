# Performance Epoch 3: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-29T18:29:52.344Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |
| `001-client-sqlite-set-reads` | checkpoint | `d7d0adf0d` | #3470 | — | Client SQLite set reads and no-op skips | 5 improved, 0 regressed, 0 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `001-client-sqlite-set-reads`)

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
| API DB | Canary API SQL statements | 30,908 stmts | 30,875 stmts | -33 (-0.1%) | unchanged |
| API DB | Canary API in-tx statements | 25,713 stmts | 25,689 stmts | -24 (-0.1%) | unchanged |
| API DB | Canary API lock-hold statements | 18,160 stmts | 18,160 stmts | 0 | unchanged |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,612 repeats | -1 (-0.1%) | unchanged |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 73,335 stmts | -7,070 (-8.8%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,152 stmts | -534 (-5.5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 11,495.5 ms | -1,043 (-8.3%) | improved |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 47.2 ms | -24 (-33.7%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,318 reqs | -4 (-0.1%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 118,337 stmts | -58 (0%) | unchanged |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 7,315 repeats | -1 (0%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 238,783 stmts | -29,870 (-11.1%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 71,238 B | 71,238 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 587,356 B | 587,356 B | 0 | unchanged |
| Reload | Settled reload API statements | 61 stmts | 61 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,391 B | -2 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 584 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 14,219,925 B | 14,219,977 B | +52 (+0%) | unchanged |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 101 stmts | 0 | unchanged |

## Step-by-Step Deltas & Tradeoffs

### `000-baseline` -> `001-client-sqlite-set-reads`

Client SQLite set reads and no-op skips. Revisions: `200b32be7` ->
`d7d0adf0d`. Improved: **5**, Regressed: **0**, Tradeoffs: **0**.

Notes: Client-only: no request, byte, or API statement moved beyond noise. One
policy-checkpoint load per keying transaction across principal types;
recovery-memo and evidence pins read as one set; public history stage and
prefix in one statement; registration heads seeded by set reads; the empty
discovery acknowledgement skipped; the directory bindings reuse the
organization's selection. Left out because the argument for them did not
close: the owed-reads skip on an empty listing (it samples a pause under the
mutation lock), the final-loop set read in projection recovery (it would
compare later principals against an older read), and the app's self-contact
set load (no public facade). Both sweeps ran on an idle machine, so the timing
rows compare.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 73,335 stmts | -7,070 (-8.8%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,152 stmts | -534 (-5.5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 11,495.5 ms | -1,043 (-8.3%) | improved |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 47.2 ms | -24 (-33.7%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 238,783 stmts | -29,870 (-11.1%) | improved |

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,367 | 59 | 2,744 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,109 | 532,309 | 38,579 | 6 | 2,537 | 138 | 4,868 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 9,509 | 526 | 22,132 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 1,037 | 63 | 1,642 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,608 | 80 | 3,543 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,439 | 156 | 5,154 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,821 | 40,653 | 5,459 | 1 | 1,885 | 89 | 3,329 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 3,045 | 126 | 8,027 |
| `PaneRestartRequestVolume` | 36 | 13,768 | 62,427 | 2,165 | 0 | 7,448 | 375 | 21,896 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 290 | 2 | 1,485,232 | 2,936,484 | 7,177 | 408 | 12,472 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,952 | 3,850,921 | 13,119 | 728 | 24,354 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,958 | 3,316,158 | 5,959 | 300 | 12,420 |
| `deviceFirstCatchUp` | 276 | 2 | 2,175,628 | 1,876,861 | 8,435 | 450 | 17,718 |
| `documentPurge` | 405 | 8 | 2,574,308 | 4,298,618 | 10,761 | 627 | 21,902 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,162 | 140 | 2,988 |
| `groupShrinkCarry` | 1,041 | 19 | 4,184,608 | 16,538,443 | 29,052 | 1,990 | 62,036 |
| `multiLinkDocument` | 270 | 6 | 1,373,628 | 3,555,520 | 7,312 | 480 | 15,726 |
| `nestedTree` | 494 | 13 | 1,987,138 | 8,028,892 | 13,653 | 910 | 28,056 |
| `realtimeHints` | 188 | 3 | 1,602,810 | 1,138,947 | 5,875 | 348 | 11,007 |
| `rotationHistory` | 466 | 11 | 1,742,803 | 7,384,398 | 11,593 | 762 | 24,255 |
| `stagedBaseline` | 113 | 3 | 37,029,050 | 73,672,454 | 3,239 | 172 | 5,849 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 259 | 41 | 392 | 11,227 | 377,847 |
| 10 | 1 | settled | 2 | 173.5 | 34 | 97 | 10,442 | 316,104 |
| 13 | 1 | peer-edited | 12 | 516 | 271 | 775 | 82,413 | 1,584,979 |
| 100 | 10 | first | 3 | 555 | 68 | 2,561 | 78,212 | 653,386 |
| 100 | 10 | settled | 2 | 261.5 | 61 | 161 | 71,238 | 587,356 |
| 103 | 10 | peer-edited | 12 | 527 | 298 | 884 | 143,226 | 1,856,218 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 17.3 | 9.3 | 10 | 17 | 115,391 |
| 100 | revalidation | 17.2 | 7.1 | 10 | 17 | 115,391 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 342 | 2,499,972 | 578 | 1,156 |
| `group-share` | 4 | 3 | 8 | 0 | 342 | 2,499,407 | 578 | 1,034 |
| `group-shrink` | 1 | 3 | 10 | 1 | 583 | 4,754,862 | 934 | 1,501 |
| `group-shrink` | 4 | 3 | 10 | 1 | 584 | 5,126,064 | 932 | 1,649 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 349 | 3,171,876 | 491 | 708 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 371 | 4,215,726 | 504 | 777 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 358 | 3,576,019 | 566 | 891 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 360 | 3,802,581 | 573 | 939 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 265 | 2,536,063 | 483 | 752 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 275 | 3,233,516 | 500 | 892 |
| `subtree-move` | 1 | 3 | 5 | 0 | 171 | 1,531,552 | 330 | 492 |
| `subtree-move` | 4 | 3 | 5 | 0 | 171 | 1,832,724 | 330 | 544 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,366 | 12,416,472 | 2,857 | 2,771 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 14,219,977 | 2,879 | 2,994 |
| `roster-vouched-share` | 1 | 3 | 21 | 0 | 594 | 4,689,895 | 888 | 1,088 |
| `roster-vouched-share` | 4 | 3 | 20 | 0 | 599 | 5,490,853 | 855 | 1,143 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 95 | 224 | 126.2 |
| `seed-history` | 5 | no | — | 4 | 95 | 224 | 479 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 100 | 372 | 46 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 101 | 372 | 110.8 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,403 | 42.9 |
| `fresh-reader-sync` | 5 | no | — | 30 | 601 | 1,403 | 438.4 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 100 | 456 | 5.5 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 101 | 456 | 234.8 |
