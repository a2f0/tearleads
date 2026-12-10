# Performance Epoch 5: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-12-10T14:27:44.597Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | #3838 | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
| `002-api-projection-set-loads` | checkpoint | `9124bcd07` | #3839 | — | Claude Fable 5.2 (low) | Writer-projection and pull reads as set loads | 7 improved, 8 regressed, 3 tradeoffs |
| `003-device-chain-reads` | checkpoint | `464f440a2` | — | — | Claude Fable 5.2 (low) | Sign-in probes its device chain head | 7 improved, 1 regressed, 1 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `003-device-chain-reads`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 17 phases | -1 (-5.6%) | improved |
| Wire | Canary requests | 212 reqs | 201 reqs | -11 (-5.2%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,047,307 B | -1,728 (-0.1%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,386,664 B | -85,253 (-5.8%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 109,633 B | -19,242 (-14.9%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 8 reads | -3 (-27.3%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,508 stmts | -432 (-1.5%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,952 stmts | -323 (-1.5%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,895 stmts | -46 (-0.3%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,214 repeats | -4 (-0.3%) | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 78,978 stmts | -3,173 (-3.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,744 stmts | -108 (-1.1%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 16,778.1 ms | +916 (+5.8%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 52.8 ms | -0.5 (-0.9%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 3,942 reqs | -130 (-3.2%) | improved |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 96,753 stmts | -2,978 (-3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,333 repeats | -55 (-1%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 229,534 stmts | -74 (0%) | unchanged |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,918 B | -7 (0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 99 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,663 B | +2 (+0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,963,293 B | -75,840 (-1.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | 0 | unchanged |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,319 ms | -612 (-6.9%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,793 B | +158 (+0%) | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 398.5 stmts | -560 (-58.4%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,782,905 B | -570,445 (-6.8%) | improved |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,684 stmts | 0 | unchanged |

## Step-by-Step Deltas & Tradeoffs

### `000-baseline` -> `001-index-pass-state`

Index passes read entry and pass state once. Revisions: `131ae7e9e` ->
`65c2e7294`. Agent: Claude Fable 5.2 (low). Improved: **9**, Regressed: **5**,
Tradeoffs: **3**.

Notes: Not an idle sweep: three implementer agents were building and testing.
The change is client SQLite only: canary client statements 82,151 to 78,665
(index statements in the four indexing canaries 4,738 to 2,878). Every other
moved row is load or ordering. Scenario requests +39 and API statements +638
are batched pulls arriving as single syncs (+36 sync, -16 pulls/query):
unmodified main measured 4,108 requests and 100,280 statements under the same
load against 4,072 and 99,731 idle. Canary requests -7, response bytes and API
statements moved with the same orderings. Client SQLite duration and lock hold
follow the load. Two review repairs after this sweep make a pass that began
with something to index and indexed nothing count again at its end (one
statement on that pass); a pass with nothing to index is unchanged.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 212 reqs | 205 reqs | -7 (-3.3%) | improved |
| Wire | Canary response bytes | 1,471,917 B | 1,406,570 B | -65,347 (-4.4%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 88,459 B | -40,416 (-31.4%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 10 reads | -1 (-9.1%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,389 stmts | -551 (-2%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,724 stmts | -551 (-2.5%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,717 stmts | -224 (-1.4%) | improved |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 78,665 stmts | -3,486 (-4.2%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,698 stmts | -154 (-1.6%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 27,994.2 ms | +12,132.1 (+76.5%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 101.6 ms | +48.3 (+90.6%) | REGRESSED |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 4,111 reqs | +39 (+1%) | REGRESSED |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 100,369 stmts | +638 (+0.6%) | REGRESSED |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 7,049,717 B | +10,584 (+0.2%) | REGRESSED |

**Tradeoffs:**

- **Client SQLite** regressed (Canary SQLite total duration: +12132.1 ms
  (+76.5%); Canary SQLite max lock hold: +48.3 ms (+90.6%)) while **Wire**,
  **API DB**, **Client SQLite** improved (Canary redundant response bytes:
  -40416 B (-31.4%); Exact-head policy re-reads: -1 reads (-9.1%); Canary
  response bytes: -65347 B (-4.4%))
- **Scenarios** regressed (Bob-and-Alice HTTP requests: +39 reqs (+1%);
  Bob-and-Alice API statements: +638 stmts (+0.6%)) while **Wire**, **API
  DB**, **Client SQLite** improved (Canary redundant response bytes: -40416 B
  (-31.4%); Exact-head policy re-reads: -1 reads (-9.1%); Canary response
  bytes: -65347 B (-4.4%))
- **Rotations** regressed (Rotation fresh-reader PG bytes returned: +10584 B
  (+0.2%)) while **Wire**, **API DB**, **Client SQLite** improved (Canary
  redundant response bytes: -40416 B (-31.4%); Exact-head policy re-reads: -1
  reads (-9.1%); Canary response bytes: -65347 B (-4.4%))

### `001-index-pass-state` -> `002-api-projection-set-loads`

Writer-projection and pull reads as set loads. Revisions: `65c2e7294` ->
`9124bcd07`. Agent: Claude Fable 5.2 (low). Improved: **7**, Regressed: **8**,
Tradeoffs: **3**.

Notes: Not an idle sweep (two implementer agents were working), and lighter
load than checkpoint 001, so compare the ordering-sensitive rows with the
baseline, not with 001: canary requests 212 to 210, canary API statements
27,940 to 27,621, scenario requests 4,072 to 4,093 (batched pulls arriving as
single syncs under load, as at 001). The change is API statements and
PostgreSQL bytes only: the cold 54-folder pull 958.5 to 399.5 PostgreSQL
statements and 8.35 MB to 7.78 MB returned, scenario API statements 99,731 to
97,515, fresh-reader rotation bytes 7.04 MB to 6.96 MB. Requests, HTTP bytes,
and client SQLite are untouched by it. Measured on the index-pass branch
(#3838) plus the four API commits, before #3838 was squashed.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 205 reqs | 210 reqs | +5 (+2.4%) | REGRESSED |
| Wire | Canary response bytes | 1,406,570 B | 1,447,370 B | +40,800 (+2.9%) | REGRESSED |
| Wire | Canary redundant response bytes | 88,459 B | 110,465 B | +22,006 (+24.9%) | REGRESSED |
| Wire | Exact-head policy re-reads | 10 reads | 11 reads | +1 (+10%) | REGRESSED |
| API DB | Canary API SQL statements | 27,389 stmts | 27,621 stmts | +232 (+0.8%) | REGRESSED |
| API DB | Canary API in-tx statements | 21,724 stmts | 21,959 stmts | +235 (+1.1%) | REGRESSED |
| API DB | Canary API lock-hold statements | 15,717 stmts | 15,892 stmts | +175 (+1.1%) | REGRESSED |
| Client SQLite | Canary SQLite tx controls | 9,698 stmts | 9,806 stmts | +108 (+1.1%) | REGRESSED |
| Client SQLite | Canary SQLite total duration | 27,994.2 ms | 15,806 ms | -12,188.2 (-43.5%) | improved |
| Client SQLite | Canary SQLite max lock hold | 101.6 ms | 50.5 ms | -51.1 (-50.3%) | improved |
| Scenarios | Bob-and-Alice API statements | 100,369 stmts | 97,515 stmts | -2,854 (-2.8%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,408 repeats | 5,352 repeats | -56 (-1%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 7,049,717 B | 6,963,171 B | -86,546 (-1.2%) | improved |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 399.5 stmts | -559 (-58.3%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,193 B | 7,782,774.5 B | -570,418.5 (-6.8%) | improved |

**Tradeoffs:**

- **Wire** regressed (Canary requests: +5 reqs (+2.4%); Canary response bytes:
  +40800 B (+2.9%); Canary redundant response bytes: +22006 B (+24.9%)) while
  **Client SQLite**, **Scenarios**, **Rotations**, **Hydration** improved
  (Cold folder pull PG statements: -559 stmts (-58.3%); Canary SQLite max lock
  hold: -51.1 ms (-50.3%); Canary SQLite total duration: -12188.2 ms (-43.5%))
- **API DB** regressed (Canary API SQL statements: +232 stmts (+0.8%); Canary
  API in-tx statements: +235 stmts (+1.1%); Canary API lock-hold statements:
  +175 stmts (+1.1%)) while **Client SQLite**, **Scenarios**, **Rotations**,
  **Hydration** improved (Cold folder pull PG statements: -559 stmts (-58.3%);
  Canary SQLite max lock hold: -51.1 ms (-50.3%); Canary SQLite total
  duration: -12188.2 ms (-43.5%))
- **Client SQLite** regressed (Canary SQLite tx controls: +108 stmts (+1.1%))
  while **Client SQLite**, **Scenarios**, **Rotations**, **Hydration**
  improved (Cold folder pull PG statements: -559 stmts (-58.3%); Canary SQLite
  max lock hold: -51.1 ms (-50.3%); Canary SQLite total duration: -12188.2 ms
  (-43.5%))

### `002-api-projection-set-loads` -> `003-device-chain-reads`

Sign-in probes its device chain head. Revisions: `9124bcd07` -> `464f440a2`.
Agent: Claude Fable 5.2 (low). Improved: **7**, Regressed: **1**, Tradeoffs:
**1**.

Notes: Not an idle sweep (three implementer agents were working); timing rows
follow the load. Canary requests 212 to 201: the eleven requests device chains
added since Epoch 4 are gone (sign-in's chain and keys reads, and the
same-operation refresh of an added member's chain); canary response bytes
1,471,917 to 1,386,664; exact-head re-reads 11 to 8. Scenario requests 4,072
to 3,942 under load, where batched pulls arrive as single syncs (about +20 to
+40 at checkpoints 001 and 002). The cold pull's sign-in is unchanged at 18
serial requests: a new install adding itself has no checkpoint to probe from.
Measured on the API set-load branch (#3839) plus the five device-chain
commits, before #3839 was squashed.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Drifted canary ceilings | 18 phases | 17 phases | -1 (-5.6%) | improved |
| Wire | Canary requests | 210 reqs | 201 reqs | -9 (-4.3%) | improved |
| Wire | Canary response bytes | 1,447,370 B | 1,386,664 B | -60,706 (-4.2%) | improved |
| Wire | Canary redundant response bytes | 110,465 B | 109,633 B | -832 (-0.8%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 8 reads | -3 (-27.3%) | improved |
| Client SQLite | Canary SQLite total duration | 15,806 ms | 16,778.1 ms | +972.1 (+6.2%) | REGRESSED |
| Scenarios | Bob-and-Alice HTTP requests | 4,093 reqs | 3,942 reqs | -151 (-3.7%) | improved |
| Scenarios | Bob-and-Alice API statements | 97,515 stmts | 96,753 stmts | -762 (-0.8%) | improved |

**Tradeoffs:**

- **Client SQLite** regressed (Canary SQLite total duration: +972.1 ms
  (+6.2%)) while **Schema**, **Wire**, **Scenarios** improved (Exact-head
  policy re-reads: -3 reads (-27.3%); Drifted canary ceilings: -1 phases
  (-5.6%); Canary requests: -9 reqs (-4.3%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,216 | 36 | 2,700 |
| `DualPaneProvider.groupsRequestVolume` | 56 | 881,690 | 582,758 | 24,259 | 1 | 2,103 | 104 | 5,000 |
| `DualPaneProvider.sharing` | 31 | 135,496 | 381,240 | 33,524 | 1 | 8,118 | 407 | 22,704 |
| `ExplorerUploadRequestVolume` | 4 | 54,449 | 2,096 | 384 | 0 | 994 | 53 | 1,804 |
| `FolderMutationRequestVolume` | 20 | 142,675 | 41,705 | 23,239 | 5 | 1,454 | 59 | 3,593 |
| `GroupMutationRequestVolume` | 26 | 172,310 | 237,606 | 18,994 | 1 | 2,258 | 129 | 5,347 |
| `OrganizationBootstrapRequestVolume` | 19 | 640,323 | 38,856 | 5,266 | 0 | 1,752 | 87 | 3,577 |
| `PaneReconnectRequestVolume` | 11 | 5,005 | 60,453 | 1,482 | 0 | 2,625 | 80 | 9,025 |
| `PaneRestartRequestVolume` | 34 | 15,359 | 41,950 | 2,485 | 0 | 6,988 | 259 | 25,228 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 333 | 2 | 2,692,262 | 4,043,597 | 7,755 | 406 | 15,290 |
| `billingPurgeRecovery` | 447 | 5 | 6,152,057 | 5,527,708 | 10,929 | 557 | 25,542 |
| `concurrentFirstWriters` | 243 | 3 | 1,588,430 | 4,143,128 | 4,919 | 194 | 12,395 |
| `deviceFirstCatchUp` | 262 | 2 | 2,883,300 | 2,346,964 | 7,295 | 324 | 16,088 |
| `documentPurge` | 375 | 6 | 3,481,510 | 5,308,483 | 9,109 | 435 | 21,682 |
| `firstMemberAdd` | 48 | 0 | 983,118 | 465,799 | 1,995 | 120 | 2,944 |
| `groupShrinkCarry` | 923 | 18 | 5,488,115 | 17,825,585 | 22,974 | 1,459 | 59,567 |
| `multiLinkDocument` | 253 | 3 | 1,790,560 | 4,140,252 | 6,353 | 360 | 15,288 |
| `nestedTree` | 444 | 11 | 2,632,475 | 8,684,902 | 10,712 | 679 | 26,891 |
| `realtimeHints` | 180 | 3 | 2,119,216 | 1,375,066 | 5,133 | 261 | 10,156 |
| `rotationHistory` | 434 | 9 | 2,314,051 | 8,549,445 | 9,579 | 538 | 23,691 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 207 | 39 | 372 | 10,105 | 268,659 |
| 10 | 1 | settled | 2 | 123 | 31 | 80 | 4,674 | 198,321 |
| 13 | 1 | peer-edited | 9 | 482 | 177 | 748 | 97,969 | 893,742 |
| 100 | 10 | first | 3 | 503 | 65 | 2,472 | 71,298 | 531,059 |
| 100 | 10 | settled | 2 | 186 | 49 | 99 | 23,899 | 342,918 |
| 103 | 10 | peer-edited | 10 | 495 | 219 | 812 | 117,074 | 1,111,488 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 16.5 | 12.2 | 10 | 17 | 76,663 |
| 100 | revalidation | 16.5 | 7.7 | 10 | 17 | 76,663 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 331 | 1,605,044 | 563 | 1,013 |
| `group-share` | 4 | 3 | 8 | 0 | 331 | 1,605,042 | 563 | 966 |
| `group-shrink` | 1 | 3 | 12 | 1 | 574 | 3,150,006 | 905 | 1,222 |
| `group-shrink` | 4 | 3 | 12 | 1 | 575 | 3,531,458 | 903 | 1,304 |
| `stale-writer-repair` | 1 | 3 | 12 | 1 | 289 | 2,153,220 | 433 | 589 |
| `stale-writer-repair` | 4 | 3 | 12 | 1 | 313 | 3,328,913 | 448 | 752 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,415,894 | 556 | 760 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,647,460 | 563 | 821 |
| `grantee-subtree-repair` | 1 | 3 | 9 | 1 | 233 | 1,890,851 | 498 | 765 |
| `grantee-subtree-repair` | 4 | 3 | 9 | 1 | 243 | 2,599,744 | 515 | 959 |
| `subtree-move` | 1 | 3 | 6 | 0 | 163 | 1,228,026 | 300 | 504 |
| `subtree-move` | 4 | 3 | 6 | 0 | 163 | 1,537,530 | 300 | 560 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 622 | 5,682,410 | 2,641 | 2,024 |
| `fresh-reader-hydration` | 4 | 3 | 29 | 0 | 640 | 6,963,293 | 2,666 | 2,295 |
| `roster-vouched-share` | 1 | 3 | 10 | 0 | 176 | 854,742 | 290 | 309 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 175 | 854,399 | 290 | 309 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 85 | 220 | 134.2 |
| `seed-history` | 5 | no | — | 4 | 85 | 220 | 442.7 |
| `first-unlink-rotate` | 1 | no | keyring | 2 | 56 | 216 | 0.4 |
| `first-unlink-rotate` | 5 | no | keyring | 2 | 56 | 216 | 0.1 |
| `fresh-reader-sync` | 1 | no | — | 15 | 242 | 1,279 | 67.3 |
| `fresh-reader-sync` | 5 | no | — | 15 | 242 | 1,279 | 156.3 |
| `second-unlink-rotate` | 1 | no | keyring | 2 | 56 | 213 | 0 |
| `second-unlink-rotate` | 5 | no | keyring | 2 | 56 | 213 | 0.1 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 18 | 8,319 | 6,408.5 | 354 | 2,590,793 | 398.5 | 7,782,905 | 6,684 |
