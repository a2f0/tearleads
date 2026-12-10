# Performance Epoch 5: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-12-10T14:27:44.597Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Agent | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `131ae7e9e` | — | — | Claude Fable 5.2 (low) | Clean main baseline | Epoch baseline |
| `001-index-pass-state` | checkpoint | `65c2e7294` | — | — | Claude Fable 5.2 (low) | Index passes read entry and pass state once | 9 improved, 5 regressed, 3 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `001-index-pass-state`)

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

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,223 | 36 | 2,735 |
| `DualPaneProvider.groupsRequestVolume` | 62 | 881,532 | 623,824 | 24,847 | 2 | 2,186 | 104 | 5,028 |
| `DualPaneProvider.sharing` | 26 | 133,116 | 339,891 | 11,570 | 1 | 8,116 | 405 | 22,756 |
| `ExplorerUploadRequestVolume` | 4 | 54,449 | 2,096 | 384 | 0 | 998 | 53 | 1,832 |
| `FolderMutationRequestVolume` | 20 | 142,675 | 41,705 | 23,239 | 5 | 1,460 | 59 | 3,635 |
| `GroupMutationRequestVolume` | 27 | 172,310 | 237,766 | 19,058 | 2 | 2,270 | 129 | 5,381 |
| `OrganizationBootstrapRequestVolume` | 21 | 640,323 | 58,885 | 5,394 | 0 | 1,760 | 87 | 3,603 |
| `PaneReconnectRequestVolume` | 11 | 5,005 | 60,453 | 1,482 | 0 | 2,632 | 81 | 8,974 |
| `PaneRestartRequestVolume` | 34 | 15,359 | 41,950 | 2,485 | 0 | 6,744 | 265 | 24,721 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 357 | 2 | 2,692,309 | 4,322,784 | 8,046 | 406 | 15,324 |
| `billingPurgeRecovery` | 461 | 5 | 6,152,077 | 5,666,649 | 11,358 | 563 | 25,579 |
| `concurrentFirstWriters` | 254 | 3 | 1,588,114 | 4,221,402 | 5,220 | 194 | 12,357 |
| `deviceFirstCatchUp` | 272 | 2 | 2,882,330 | 2,505,763 | 7,316 | 321 | 16,069 |
| `documentPurge` | 397 | 6 | 3,481,376 | 5,506,967 | 9,467 | 453 | 21,704 |
| `firstMemberAdd` | 54 | 0 | 983,118 | 525,458 | 2,027 | 120 | 2,956 |
| `groupShrinkCarry` | 959 | 17 | 5,491,232 | 18,202,260 | 24,024 | 1,488 | 59,783 |
| `multiLinkDocument` | 261 | 3 | 1,790,560 | 4,219,534 | 6,568 | 368 | 15,225 |
| `nestedTree` | 464 | 10 | 2,634,586 | 8,909,863 | 11,289 | 696 | 26,863 |
| `realtimeHints` | 190 | 3 | 2,120,246 | 1,491,149 | 5,229 | 261 | 10,157 |
| `rotationHistory` | 442 | 9 | 2,314,184 | 8,690,828 | 9,825 | 538 | 23,604 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 229 | 39 | 372 | 10,105 | 268,668 |
| 10 | 1 | settled | 2 | 115 | 31 | 80 | 4,674 | 198,327 |
| 13 | 1 | peer-edited | 10 | 525 | 224 | 748 | 97,832 | 1,044,623 |
| 100 | 10 | first | 3 | 538 | 65 | 2,472 | 71,298 | 531,076 |
| 100 | 10 | settled | 2 | 174 | 49 | 99 | 23,899 | 342,929 |
| 103 | 10 | peer-edited | 10 | 515 | 242 | 812 | 117,074 | 1,189,236 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 16.9 | 11.8 | 10 | 17 | 76,661 |
| 100 | revalidation | 14.6 | 9 | 10 | 17 | 76,661 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 332 | 1,605,333 | 563 | 997 |
| `group-share` | 4 | 3 | 8 | 0 | 332 | 1,605,382 | 563 | 947 |
| `group-shrink` | 1 | 3 | 12 | 1 | 574 | 3,149,732 | 905 | 1,212 |
| `group-shrink` | 4 | 3 | 12 | 1 | 575 | 3,531,268 | 903 | 1,266 |
| `stale-writer-repair` | 1 | 3 | 12 | 1 | 292 | 2,155,371 | 433 | 588 |
| `stale-writer-repair` | 4 | 3 | 12 | 1 | 316 | 3,332,210 | 448 | 737 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,415,910 | 556 | 748 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,647,535 | 563 | 794 |
| `grantee-subtree-repair` | 1 | 3 | 9 | 1 | 235 | 1,891,037 | 498 | 757 |
| `grantee-subtree-repair` | 4 | 3 | 9 | 1 | 245 | 2,599,978 | 515 | 988 |
| `subtree-move` | 1 | 3 | 6 | 0 | 164 | 1,228,158 | 300 | 474 |
| `subtree-move` | 4 | 3 | 6 | 0 | 164 | 1,537,698 | 300 | 537 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 730 | 5,757,686 | 2,641 | 2,113 |
| `fresh-reader-hydration` | 4 | 3 | 29 | 0 | 751 | 7,049,717 | 2,653 | 2,349 |
| `roster-vouched-share` | 1 | 3 | 11 | 0 | 179 | 855,082 | 334 | 352 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 178 | 854,753 | 290 | 327 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 85 | 220 | 143.8 |
| `seed-history` | 5 | no | — | 4 | 85 | 220 | 516.4 |
| `first-unlink-rotate` | 1 | no | keyring | 2 | 56 | 216 | 0.2 |
| `first-unlink-rotate` | 5 | no | keyring | 2 | 56 | 216 | 0.7 |
| `fresh-reader-sync` | 1 | no | — | 15 | 293 | 1,279 | 35 |
| `fresh-reader-sync` | 5 | no | — | 15 | 293 | 1,279 | 71.2 |
| `second-unlink-rotate` | 1 | no | keyring | 2 | 56 | 213 | 0.3 |
| `second-unlink-rotate` | 5 | no | keyring | 2 | 56 | 213 | 0.1 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 18 | 8,733.5 | 6,802 | 374 | 2,590,635 | 958.5 | 8,353,193 | 6,684 |
