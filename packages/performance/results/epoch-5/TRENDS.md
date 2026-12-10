# Performance Epoch 5: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-12-10T14:27:44.597Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | #3838 | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |
| `002-api-projection-set-loads` | checkpoint | `9124bcd07` | — | — | Claude Fable 5.2 (low) | Writer-projection and pull reads as set loads | 7 improved, 8 regressed, 3 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `002-api-projection-set-loads`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 18 phases | 0 | unchanged |
| Wire | Canary requests | 212 reqs | 210 reqs | -2 (-0.9%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,047,307 B | -1,728 (-0.1%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,447,370 B | -24,547 (-1.7%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 110,465 B | -18,410 (-14.3%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 11 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 27,940 stmts | 27,621 stmts | -319 (-1.1%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,959 stmts | -316 (-1.4%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,892 stmts | -49 (-0.3%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,215 repeats | -3 (-0.2%) | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 79,022 stmts | -3,129 (-3.8%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,806 stmts | -46 (-0.5%) | unchanged |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 15,806 ms | -56.1 (-0.4%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 50.5 ms | -2.8 (-5.3%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 4,093 reqs | +21 (+0.5%) | REGRESSED |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 97,515 stmts | -2,216 (-2.2%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,352 repeats | -36 (-0.7%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 229,810 stmts | +202 (+0.1%) | unchanged |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,929 B | +4 (+0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 99 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,663 B | +2 (+0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,963,171 B | -75,962 (-1.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 18 reqs | 0 | unchanged |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,560.5 ms | -370.5 (-4.1%) | unchanged |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,635 B | 0 | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 399.5 stmts | -559 (-58.3%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,782,774.5 B | -570,575.5 (-6.8%) | improved |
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

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,220 | 36 | 2,710 |
| `DualPaneProvider.groupsRequestVolume` | 61 | 881,690 | 622,976 | 24,771 | 2 | 2,112 | 105 | 5,004 |
| `DualPaneProvider.sharing` | 32 | 135,496 | 381,539 | 33,652 | 2 | 8,167 | 407 | 22,727 |
| `ExplorerUploadRequestVolume` | 4 | 54,449 | 2,096 | 384 | 0 | 998 | 53 | 1,802 |
| `FolderMutationRequestVolume` | 20 | 142,675 | 41,705 | 23,239 | 5 | 1,456 | 59 | 3,582 |
| `GroupMutationRequestVolume` | 27 | 172,310 | 237,766 | 19,058 | 2 | 2,268 | 129 | 5,357 |
| `OrganizationBootstrapRequestVolume` | 21 | 640,323 | 58,885 | 5,394 | 0 | 1,760 | 87 | 3,593 |
| `PaneReconnectRequestVolume` | 11 | 5,005 | 60,453 | 1,482 | 0 | 2,643 | 80 | 9,072 |
| `PaneRestartRequestVolume` | 34 | 15,359 | 41,950 | 2,485 | 0 | 6,997 | 259 | 25,175 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 349 | 2 | 2,692,337 | 4,202,774 | 7,791 | 406 | 15,300 |
| `billingPurgeRecovery` | 461 | 5 | 6,152,097 | 5,666,665 | 10,999 | 557 | 25,571 |
| `concurrentFirstWriters` | 251 | 3 | 1,588,414 | 4,222,249 | 4,958 | 194 | 12,430 |
| `deviceFirstCatchUp` | 270 | 2 | 2,881,562 | 2,505,169 | 7,154 | 319 | 16,016 |
| `documentPurge` | 396 | 6 | 3,481,463 | 5,507,104 | 9,189 | 435 | 21,711 |
| `firstMemberAdd` | 54 | 0 | 983,118 | 525,458 | 2,013 | 120 | 2,956 |
| `groupShrinkCarry` | 956 | 17 | 5,516,302 | 18,227,889 | 23,309 | 1,483 | 59,846 |
| `multiLinkDocument` | 263 | 3 | 1,790,560 | 4,220,132 | 6,393 | 360 | 15,360 |
| `nestedTree` | 460 | 11 | 2,631,375 | 8,739,343 | 10,911 | 679 | 26,864 |
| `realtimeHints` | 189 | 3 | 2,119,511 | 1,467,672 | 5,156 | 261 | 10,124 |
| `rotationHistory` | 444 | 9 | 2,313,830 | 8,647,729 | 9,642 | 538 | 23,632 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 200 | 39 | 372 | 10,105 | 268,668 |
| 10 | 1 | settled | 2 | 118.5 | 31 | 80 | 4,674 | 198,327 |
| 13 | 1 | peer-edited | 10 | 1,151 | 201 | 748 | 97,832 | 966,902 |
| 100 | 10 | first | 3 | 501 | 65 | 2,472 | 71,298 | 531,076 |
| 100 | 10 | settled | 2 | 180 | 49 | 99 | 23,899 | 342,929 |
| 103 | 10 | peer-edited | 10 | 1,606 | 219 | 812 | 117,074 | 1,111,537 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 17.4 | 11.5 | 10 | 17 | 76,663 |
| 100 | revalidation | 16.4 | 10.2 | 10 | 17 | 76,663 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 331 | 1,605,050 | 563 | 1,236 |
| `group-share` | 4 | 3 | 8 | 0 | 331 | 1,605,047 | 563 | 989 |
| `group-shrink` | 1 | 3 | 12 | 1 | 574 | 3,149,555 | 905 | 1,075 |
| `group-shrink` | 4 | 3 | 12 | 1 | 575 | 3,531,131 | 903 | 1,409 |
| `stale-writer-repair` | 1 | 3 | 12 | 1 | 290 | 2,153,226 | 433 | 532 |
| `stale-writer-repair` | 4 | 3 | 12 | 1 | 314 | 3,328,940 | 448 | 812 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,415,868 | 556 | 706 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,647,488 | 563 | 815 |
| `grantee-subtree-repair` | 1 | 3 | 9 | 1 | 234 | 1,890,757 | 498 | 765 |
| `grantee-subtree-repair` | 4 | 3 | 9 | 1 | 244 | 2,599,649 | 515 | 1,011 |
| `subtree-move` | 1 | 3 | 6 | 0 | 163 | 1,227,906 | 300 | 472 |
| `subtree-move` | 4 | 3 | 6 | 0 | 163 | 1,537,410 | 300 | 576 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 620 | 5,671,786 | 2,651 | 2,087 |
| `fresh-reader-hydration` | 4 | 3 | 29 | 0 | 641 | 6,963,171 | 2,666 | 2,670 |
| `roster-vouched-share` | 1 | 3 | 10 | 0 | 178 | 854,755 | 290 | 290 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 177 | 854,400 | 290 | 334 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 85 | 220 | 127.1 |
| `seed-history` | 5 | no | — | 4 | 85 | 220 | 382.9 |
| `first-unlink-rotate` | 1 | no | keyring | 2 | 56 | 216 | 1.2 |
| `first-unlink-rotate` | 5 | no | keyring | 2 | 56 | 216 | 0 |
| `fresh-reader-sync` | 1 | no | — | 15 | 243 | 1,279 | 39.8 |
| `fresh-reader-sync` | 5 | no | — | 15 | 243 | 1,279 | 78.6 |
| `second-unlink-rotate` | 1 | no | keyring | 2 | 56 | 213 | 0.1 |
| `second-unlink-rotate` | 5 | no | keyring | 2 | 56 | 213 | 0 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 18 | 8,560.5 | 6,676.5 | 291.5 | 2,590,635 | 399.5 | 7,782,774.5 | 6,684 |
