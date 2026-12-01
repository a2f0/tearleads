# Performance Epoch 4: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-30T21:28:04.112Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `001-api-policy-and-projection-reads`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 15 phases | 18 phases | +3 (+20%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 230 reqs | -21 (-8.4%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,602,212 B | -3,488 (-0.2%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,263,227 B | -6,061 (-0.5%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 111,684 B | -1,408 (-1.2%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 27,144 stmts | -1,881 (-6.5%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 22,102 stmts | -1,760 (-7.4%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,505 stmts | -799 (-4.9%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,218 repeats | -246 (-16.8%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,530 stmts | -1,081 (-1.5%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,916 stmts | -266 (-2.9%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,682.2 ms | -549.2 (-4.5%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 54.4 ms | +3.6 (+7.1%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 2 queries | +1 (+100%) | REGRESSED |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 4,209 reqs | -255 (-5.7%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 107,120 stmts | -10,991 (-9.3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,380 repeats | -1,852 (-25.6%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 237,987 stmts | -5,632 (-2.3%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,415 B | -233,970 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,857 B | -39,534 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 57 reqs | -3 (-5%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 10,433,794 B | -4,317,203 (-29.3%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 175 reqs | -4 (-2.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 55 reqs | -2 (-3.5%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 23,438 ms | -765.5 (-3.2%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,452,071 B | -1,246 (-0.1%) | unchanged |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 3,329.5 stmts | -611 (-15.5%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 18,996,497 B | -12,212,790 (-39.1%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 8,199 stmts | +36 (+0.4%) | unchanged |

## Step-by-Step Deltas & Tradeoffs

### `000-baseline` -> `001-api-policy-and-projection-reads`

SDK metadata debts (#3515) + API policy and projection reads. Revisions:
`e32782213` -> `e0f282cc2`. Improved: **25**, Regressed: **3**, Tradeoffs:
**3**.

Notes: Idle sweep combining #3515 (SDK metadata listing debt settlement,
warmer reuse, pullSystemDocument retirement) and E4-D1.1..D1.5 (2 MiB
per-isolate ByteBudgetCaches with SQL SHA-256 elision for policy
payloads/envelopes and principal_history_progress, live policy + transaction
memo reuse, narrow 6-col principal_heads reads, recursive ancestor path CTE +
lateral bundle joins, demand-driven parent-lane prefetch, native UUID
watermarks, and read-only sync trims). Cold 54-folder hydration PG bytes drop
31.21 MB -> 19.00 MB (-39.1%, PG statements -611 / -15.5%); settled reload PG
bytes drop 574 KB -> 340 KB (-40.7%); realtime hub auth PG bytes drop 115 KB
-> 76 KB (-34.3%); rotation fresh-reader PG bytes drop 14.75 MB -> 10.43 MB
(-29.3%); canary requests -21 (-8.4%), exact-head policy re-reads -11
(-61.1%), canary API statements -1,881 (-6.5%), scenario API statements
-10,991 (-9.3%). Tradeoffs/intervening merges: +3 drifted canary ceilings (15
-> 18, ratcheted at end of Epoch 4); +2 client SQLite tables (66 -> 68) and
+28 settled-reload client SQLite statements (161 -> 189) from Calendar merges
(#3506, #3508, #3513) plus #3515 post-pull owed-read revalidation (trimmed in
E4-D2); +1 empty-table Seq Scan (access_manifests) on the 0-row scratch plan
probe (0 Seq Scans with enable_seqscan = off).

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Drifted canary ceilings | 15 phases | 18 phases | +3 (+20%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 230 reqs | -21 (-8.4%) | improved |
| Wire | Canary response bytes | 1,269,288 B | 1,263,227 B | -6,061 (-0.5%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 111,684 B | -1,408 (-1.2%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 27,144 stmts | -1,881 (-6.5%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 22,102 stmts | -1,760 (-7.4%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,505 stmts | -799 (-4.9%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,218 repeats | -246 (-16.8%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,530 stmts | -1,081 (-1.5%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,916 stmts | -266 (-2.9%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 2 queries | +1 (+100%) | REGRESSED |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 4,209 reqs | -255 (-5.7%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 107,120 stmts | -10,991 (-9.3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,380 repeats | -1,852 (-25.6%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 237,987 stmts | -5,632 (-2.3%) | improved |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,415 B | -233,970 (-40.7%) | improved |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,857 B | -39,534 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 57 reqs | -3 (-5%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 10,433,794 B | -4,317,203 (-29.3%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 175 reqs | -4 (-2.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 55 reqs | -2 (-3.5%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 23,438 ms | -765.5 (-3.2%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 3,329.5 stmts | -611 (-15.5%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 18,996,497 B | -12,212,790 (-39.1%) | improved |

**Tradeoffs:**

- **Schema** regressed (Drifted canary ceilings: +3 phases (+20%)) while
  **Wire**, **API DB**, **Client SQLite**, **Scenarios**, **Reload**,
  **Realtime**, **Rotations**, **Baselines**, **Hydration** improved
  (Exact-head policy re-reads: -11 reads (-61.1%); Settled reload PG bytes
  returned: -233970 B (-40.7%); Cold folder pull PG bytes returned: -12212790
  B (-39.1%))
- **Plans** regressed (Postgres generic Seq Scans: +1 queries (+100%)) while
  **Wire**, **API DB**, **Client SQLite**, **Scenarios**, **Reload**,
  **Realtime**, **Rotations**, **Baselines**, **Hydration** improved
  (Exact-head policy re-reads: -11 reads (-61.1%); Settled reload PG bytes
  returned: -233970 B (-40.7%); Cold folder pull PG bytes returned: -12212790
  B (-39.1%))
- **Reload** regressed (Settled reload client SQLite: +28 stmts (+17.4%))
  while **Wire**, **API DB**, **Client SQLite**, **Scenarios**, **Reload**,
  **Realtime**, **Rotations**, **Baselines**, **Hydration** improved
  (Exact-head policy re-reads: -11 reads (-61.1%); Settled reload PG bytes
  returned: -233970 B (-40.7%); Cold folder pull PG bytes returned: -12212790
  B (-39.1%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,192 | 38 | 2,628 |
| `DualPaneProvider.groupsRequestVolume` | 67 | 680,560 | 529,506 | 37,874 | 1 | 2,294 | 104 | 4,731 |
| `DualPaneProvider.sharing` | 41 | 104,424 | 321,894 | 31,979 | 1 | 8,565 | 407 | 22,162 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 941 | 53 | 1,571 |
| `FolderMutationRequestVolume` | 23 | 114,602 | 44,402 | 8,704 | 5 | 1,460 | 62 | 3,605 |
| `GroupMutationRequestVolume` | 28 | 165,104 | 228,325 | 23,784 | 0 | 2,202 | 129 | 5,048 |
| `OrganizationBootstrapRequestVolume` | 19 | 485,640 | 39,418 | 5,266 | 0 | 1,658 | 66 | 3,270 |
| `PaneReconnectRequestVolume` | 13 | 3,559 | 54,837 | 1,784 | 0 | 2,615 | 82 | 7,895 |
| `PaneRestartRequestVolume` | 34 | 13,765 | 42,669 | 1,909 | 0 | 6,217 | 277 | 21,620 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 286 | 2 | 1,484,080 | 2,952,735 | 6,576 | 293 | 12,454 |
| `billingPurgeRecovery` | 452 | 11 | 4,351,424 | 3,844,950 | 11,791 | 515 | 24,283 |
| `concurrentFirstWriters` | 252 | 3 | 1,179,051 | 3,367,017 | 5,508 | 194 | 12,533 |
| `deviceFirstCatchUp` | 256 | 2 | 2,172,274 | 1,820,254 | 7,362 | 312 | 16,957 |
| `documentPurge` | 397 | 8 | 2,573,801 | 4,304,735 | 9,806 | 432 | 22,053 |
| `firstMemberAdd` | 45 | 0 | 759,229 | 347,875 | 1,959 | 113 | 2,932 |
| `groupShrinkCarry` | 1,023 | 19 | 4,180,340 | 16,592,400 | 26,286 | 1,521 | 62,131 |
| `multiLinkDocument` | 263 | 6 | 1,372,960 | 3,582,920 | 6,773 | 359 | 15,624 |
| `nestedTree` | 491 | 13 | 1,996,580 | 8,252,753 | 12,278 | 714 | 28,301 |
| `realtimeHints` | 182 | 3 | 1,601,785 | 1,119,345 | 5,246 | 258 | 10,816 |
| `rotationHistory` | 453 | 11 | 1,740,499 | 7,380,523 | 10,572 | 548 | 24,035 |
| `stagedBaseline` | 109 | 3 | 37,028,666 | 73,671,260 | 2,963 | 121 | 5,868 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 269 | 39 | 402 | 10,078 | 266,135 |
| 10 | 1 | settled | 2 | 185.5 | 31 | 107 | 4,674 | 196,460 |
| 13 | 1 | peer-edited | 12 | 505 | 250 | 785 | 75,250 | 1,073,419 |
| 100 | 10 | first | 3 | 551 | 65 | 2,589 | 71,055 | 527,089 |
| 100 | 10 | settled | 2 | 255 | 49 | 189 | 23,899 | 340,415 |
| 103 | 10 | peer-edited | 12 | 536 | 268 | 912 | 94,492 | 1,217,386 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 24.3 | 7.2 | 10 | 17 | 75,857 |
| 100 | revalidation | 22.3 | 6.6 | 10 | 17 | 75,857 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 330 | 1,560,548 | 587 | 1,083 |
| `group-share` | 4 | 3 | 8 | 0 | 330 | 1,559,983 | 587 | 1,031 |
| `group-shrink` | 1 | 3 | 9 | 1 | 562 | 3,099,605 | 917 | 1,554 |
| `group-shrink` | 4 | 3 | 9 | 1 | 563 | 3,470,638 | 915 | 1,568 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 324 | 2,195,222 | 487 | 686 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 346 | 3,237,863 | 502 | 781 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,391,342 | 566 | 853 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,617,364 | 573 | 858 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 238 | 1,809,279 | 483 | 756 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 248 | 2,506,086 | 500 | 934 |
| `subtree-move` | 1 | 3 | 5 | 0 | 162 | 1,177,796 | 347 | 458 |
| `subtree-move` | 4 | 3 | 5 | 0 | 162 | 1,478,726 | 347 | 523 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,274 | 8,632,029 | 2,802 | 1,990 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,278 | 10,433,794 | 2,794 | 2,208 |
| `roster-vouched-share` | 1 | 3 | 19 | 0 | 516 | 2,910,179 | 760 | 731 |
| `roster-vouched-share` | 4 | 3 | 20 | 0 | 523 | 3,614,250 | 766 | 773 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 87 | 224 | 121.3 |
| `seed-history` | 5 | no | — | 4 | 87 | 224 | 260.6 |
| `first-unlink-rotate` | 1 | no | inline | 3 | 87 | 372 | 73.8 |
| `first-unlink-rotate` | 5 | no | inline | 3 | 88 | 372 | 153.5 |
| `fresh-reader-sync` | 1 | no | — | 29 | 537 | 1,397 | 167.4 |
| `fresh-reader-sync` | 5 | no | — | 29 | 537 | 1,397 | 121.9 |
| `second-unlink-rotate` | 1 | no | inline | 3 | 88 | 454 | 6.3 |
| `second-unlink-rotate` | 5 | no | inline | 3 | 89 | 454 | 19.7 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 175 | 55 | 23,438 | 11,270 | 11,467.5 | 2,452,071 | 3,329.5 | 18,996,497 | 8,199 |
