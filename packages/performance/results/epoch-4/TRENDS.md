# Performance Epoch 4: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-30T21:28:04.112Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `e32782213` | — | #3497, #3498, #3499, #3500 | Clean main baseline | Epoch baseline |
| `001-api-policy-and-projection-reads` | checkpoint | `e0f282cc2` | #3518 | #3500 | SDK metadata debts (#3515) + API policy and projection reads | 25 improved, 3 regressed, 3 tradeoffs |
| `002-batch-writer-projections` | checkpoint | `ae46e3c2c` | #3520 | #3499, #3500 | Batch container/document writer projections & compact v2 grants | 21 improved, 1 regressed, 1 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `002-batch-writer-projections`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 18 phases | +3 (+20%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 211 reqs | -40 (-15.9%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,607,826 B | +2,126 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,143,864 B | -125,424 (-9.9%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 69,927 B | -43,165 (-38.2%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,671 stmts | -2,354 (-8.1%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,587 stmts | -2,275 (-9.5%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,501 stmts | -803 (-4.9%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,219 repeats | -245 (-16.7%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,249 stmts | -1,362 (-1.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,908 stmts | -274 (-3%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,397.2 ms | -834.2 (-6.8%) | improved |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 47.2 ms | -3.6 (-7.1%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,738 reqs | -726 (-16.3%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 100,670 stmts | -17,441 (-14.8%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,288 repeats | -1,944 (-26.9%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 234,969 stmts | -8,650 (-3.6%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,442 B | -233,943 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,858 B | -39,533 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 37 reqs | -23 (-38.3%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,872,970 B | -7,878,027 (-53.4%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 73 reqs | -106 (-59.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 31.5 reqs | -25.5 (-44.7%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 15,637.5 ms | -8,566 (-35.4%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,053,075 B | -400,242 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 2,199.5 stmts | -1,741 (-44.2%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 10,329,296 B | -20,879,991 (-66.9%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 7,555 stmts | -608 (-7.4%) | improved |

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

### `001-api-policy-and-projection-reads` -> `002-batch-writer-projections`

Batch container/document writer projections & compact v2 grants. Revisions:
`e0f282cc2` -> `ae46e3c2c`. Improved: **21**, Regressed: **1**, Tradeoffs:
**1**.

Notes: Batched container and document writer projections (POST
/containers/writer-projections/query with includeMetadataDocument: true, POST
/documents/writer-projections/query, body knownCitations up to 512
manifest/KEK digests and 64 directory digests, ApiClient microtask coalescer),
compact binary v2 policy-history grants (~505 -> ~203 chars), and .limit(1)
lateral subqueries on containerPathReads. Resolves #3499: 54-folder cold
hydration drops from 175 to 73 HTTP requests (-58.3%, 0 GET
/documents/:id/writer-projection and 0 GET /containers/:id/writer-projection),
55 -> 31.5 serial requests (-42.7%), 23.4 s -> 15.6 s wall time at 300ms RTT
(-33.3%), 2.45 MB -> 2.05 MB HTTP response (-16.3%), 3,330 -> 2,200 PG
statements (-33.9%), and 19.00 MB -> 10.33 MB PG bytes returned (-45.6%,
-66.9% vs 31.21 MB baseline). Rotation fresh-reader requests drop 57 -> 37
(-35.1%, PG bytes -34.1%), Bob-and-Alice requests drop -471 (-11.2%, API
statements -6,450), canary requests drop 230 -> 211 (-8.3%, response bytes
-119 KB / -9.4%), and generic plan Seq Scans drop 2 -> 1. Tradeoff: +2
static-inventory unreadResponseFields (policyEvidenceByOrganization is
consumed by the wire decoder in
packages/validators/src/response/writerProjectionBatchWire.ts outside
inventory's client/app scan roots, and metadataDocumentFailure carries
diagnostic batch failure details when prefetch falls back to per-document
error reporting).

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Wire | Canary requests | 230 reqs | 211 reqs | -19 (-8.3%) | improved |
| Wire | Canary response bytes | 1,263,227 B | 1,143,864 B | -119,363 (-9.4%) | improved |
| Wire | Canary redundant response bytes | 111,684 B | 69,927 B | -41,757 (-37.4%) | improved |
| API DB | Canary API SQL statements | 27,144 stmts | 26,671 stmts | -473 (-1.7%) | improved |
| API DB | Canary API in-tx statements | 22,102 stmts | 21,587 stmts | -515 (-2.3%) | improved |
| Client SQLite | Canary SQLite max lock hold | 54.4 ms | 47.2 ms | -7.2 (-13.2%) | improved |
| Plans | Postgres generic Seq Scans | 2 queries | 1 queries | -1 (-50%) | improved |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Scenarios | Bob-and-Alice HTTP requests | 4,209 reqs | 3,738 reqs | -471 (-11.2%) | improved |
| Scenarios | Bob-and-Alice API statements | 107,120 stmts | 100,670 stmts | -6,450 (-6%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,380 repeats | 5,288 repeats | -92 (-1.7%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 237,987 stmts | 234,969 stmts | -3,018 (-1.3%) | improved |
| Rotations | Rotation fresh-reader requests | 57 reqs | 37 reqs | -20 (-35.1%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 10,433,794 B | 6,872,970 B | -3,560,824 (-34.1%) | improved |
| Hydration | Cold folder pull requests | 175 reqs | 73 reqs | -102 (-58.3%) | improved |
| Hydration | Cold folder pull serial requests | 55 reqs | 31.5 reqs | -23.5 (-42.7%) | improved |
| Hydration | Cold folder pull wall time | 23,438 ms | 15,637.5 ms | -7,800.5 (-33.3%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,452,071 B | 2,053,075 B | -398,996 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,329.5 stmts | 2,199.5 stmts | -1,130 (-33.9%) | improved |
| Hydration | Cold folder pull PG bytes returned | 18,996,497 B | 10,329,296 B | -8,667,201 (-45.6%) | improved |
| Hydration | Cold folder pull client SQLite | 8,199 stmts | 7,555 stmts | -644 (-7.9%) | improved |

**Tradeoffs:**

- **Schema** regressed (Unread 2xx OpenAPI fields: +2 fields (+66.7%)) while
  **Wire**, **API DB**, **Client SQLite**, **Plans**, **Scenarios**,
  **Rotations**, **Hydration** improved (Cold folder pull requests: -102 reqs
  (-58.3%); Postgres generic Seq Scans: -1 queries (-50%); Cold folder pull PG
  bytes returned: -8667201 B (-45.6%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,199 | 38 | 2,666 |
| `DualPaneProvider.groupsRequestVolume` | 59 | 681,473 | 488,639 | 23,382 | 1 | 2,171 | 105 | 4,646 |
| `DualPaneProvider.sharing` | 33 | 105,615 | 270,562 | 11,707 | 1 | 8,309 | 407 | 21,771 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 949 | 53 | 1,611 |
| `FolderMutationRequestVolume` | 22 | 116,637 | 37,403 | 7,359 | 5 | 1,456 | 62 | 3,606 |
| `GroupMutationRequestVolume` | 27 | 165,192 | 213,307 | 18,373 | 0 | 2,190 | 129 | 5,084 |
| `OrganizationBootstrapRequestVolume` | 19 | 485,469 | 39,093 | 5,331 | 0 | 1,665 | 66 | 3,268 |
| `PaneReconnectRequestVolume` | 12 | 5,117 | 50,979 | 1,482 | 0 | 2,501 | 82 | 7,868 |
| `PaneRestartRequestVolume` | 34 | 13,765 | 41,705 | 1,909 | 0 | 6,231 | 277 | 21,729 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 260 | 2 | 1,486,160 | 2,832,010 | 6,263 | 293 | 12,324 |
| `billingPurgeRecovery` | 401 | 11 | 4,356,399 | 3,580,697 | 11,183 | 515 | 23,991 |
| `concurrentFirstWriters` | 214 | 3 | 1,181,434 | 3,178,662 | 5,027 | 194 | 12,355 |
| `deviceFirstCatchUp` | 237 | 2 | 2,173,235 | 1,695,877 | 7,137 | 313 | 16,866 |
| `documentPurge` | 353 | 8 | 2,577,291 | 4,078,005 | 9,292 | 437 | 21,860 |
| `firstMemberAdd` | 41 | 0 | 759,692 | 327,276 | 1,926 | 113 | 2,912 |
| `groupShrinkCarry` | 893 | 19 | 4,201,287 | 15,335,787 | 24,179 | 1,462 | 60,988 |
| `multiLinkDocument` | 237 | 6 | 1,375,780 | 3,462,538 | 6,484 | 357 | 15,697 |
| `nestedTree` | 434 | 13 | 2,006,139 | 7,590,099 | 11,390 | 683 | 27,698 |
| `realtimeHints` | 172 | 3 | 1,607,049 | 1,049,019 | 5,125 | 258 | 10,772 |
| `rotationHistory` | 400 | 11 | 1,745,758 | 7,045,269 | 9,853 | 540 | 23,686 |
| `stagedBaseline` | 96 | 3 | 37,029,400 | 73,593,366 | 2,811 | 123 | 5,820 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 275 | 39 | 402 | 10,078 | 266,174 |
| 10 | 1 | settled | 2 | 189 | 31 | 107 | 4,674 | 196,495 |
| 13 | 1 | peer-edited | 10 | 537 | 230 | 785 | 69,815 | 952,636 |
| 100 | 10 | first | 3 | 558 | 65 | 2,589 | 71,055 | 527,120 |
| 100 | 10 | settled | 2 | 265.5 | 49 | 189 | 23,899 | 340,442 |
| 103 | 10 | peer-edited | 10 | 603 | 248 | 912 | 89,057 | 1,096,594 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 19.8 | 6.9 | 10 | 17 | 75,858 |
| 100 | revalidation | 18.7 | 7.5 | 10 | 17 | 75,858 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 330 | 1,560,428 | 587 | 1,109 |
| `group-share` | 4 | 3 | 8 | 0 | 330 | 1,560,004 | 587 | 1,055 |
| `group-shrink` | 1 | 3 | 9 | 1 | 562 | 3,099,355 | 917 | 1,528 |
| `group-shrink` | 4 | 3 | 9 | 1 | 563 | 3,470,838 | 915 | 1,707 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 324 | 2,195,094 | 487 | 777 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 346 | 3,238,054 | 502 | 818 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,391,116 | 566 | 848 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,617,576 | 573 | 940 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 238 | 1,809,132 | 483 | 768 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 248 | 2,506,197 | 500 | 916 |
| `subtree-move` | 1 | 3 | 5 | 0 | 162 | 1,177,720 | 347 | 479 |
| `subtree-move` | 4 | 3 | 5 | 0 | 162 | 1,478,805 | 347 | 544 |
| `fresh-reader-hydration` | 1 | 3 | 37 | 0 | 914 | 5,737,411 | 2,624 | 1,994 |
| `fresh-reader-hydration` | 4 | 3 | 37 | 0 | 925 | 6,872,970 | 2,666 | 2,295 |
| `roster-vouched-share` | 1 | 3 | 17 | 0 | 369 | 1,437,319 | 816 | 660 |
| `roster-vouched-share` | 4 | 3 | 11 | 0 | 261 | 1,165,383 | 451 | 373 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 87 | 224 | 122.6 |
| `seed-history` | 5 | no | — | 4 | 87 | 224 | 237 |
| `first-unlink-rotate` | 1 | no | inline | 3 | 87 | 375 | 16.2 |
| `first-unlink-rotate` | 5 | no | inline | 3 | 88 | 375 | 154 |
| `fresh-reader-sync` | 1 | no | — | 19 | 402 | 1,350 | 72.7 |
| `fresh-reader-sync` | 5 | no | — | 19 | 402 | 1,346 | 92.2 |
| `second-unlink-rotate` | 1 | no | inline | 3 | 88 | 454 | 5 |
| `second-unlink-rotate` | 5 | no | inline | 3 | 89 | 454 | 39.9 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 73 | 31.5 | 15,637.5 | 8,886 | 5,991.5 | 2,053,075 | 2,199.5 | 10,329,296 | 7,555 |
