# Performance Epoch 3: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-29T18:29:52.344Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |
| `001-client-sqlite-set-reads` | checkpoint | `d7d0adf0d` | #3470 | — | Client SQLite set reads and no-op skips | 5 improved, 0 regressed, 0 tradeoffs |
| `002-heads-only-document-probe` | checkpoint | `2b1dc380b` | — | — | Heads-only rows for the launch document probe | 4 improved, 2 regressed, 2 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `002-heads-only-document-probe`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 66 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 21 phases | 21 phases | 0 | unchanged |
| Wire | Canary requests | 251 reqs | 252 reqs | +1 (+0.4%) | REGRESSED |
| Wire | Canary request bytes | 1,604,513 B | 1,605,615 B | +1,102 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,289,682 B | 1,269,243 B | -20,439 (-1.6%) | improved |
| Wire | Canary redundant response bytes | 113,478 B | 113,092 B | -386 (-0.3%) | unchanged |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 30,908 stmts | 30,790 stmts | -118 (-0.4%) | unchanged |
| API DB | Canary API in-tx statements | 25,713 stmts | 25,686 stmts | -27 (-0.1%) | unchanged |
| API DB | Canary API lock-hold statements | 18,160 stmts | 18,160 stmts | 0 | unchanged |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,613 repeats | 0 | unchanged |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 72,936 stmts | -7,469 (-9.3%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,124 stmts | -562 (-5.8%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 11,908.4 ms | -630.1 (-5%) | improved |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 52 ms | -19.2 (-27%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,324 reqs | +2 (+0%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 118,528 stmts | +133 (+0.1%) | unchanged |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 7,338 repeats | +22 (+0.3%) | unchanged |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 238,861 stmts | -29,792 (-11.1%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 71,238 B | 23,899 B | -47,339 (-66.5%) | improved |
| Reload | Settled reload PG bytes returned | 587,356 B | 574,411 B | -12,945 (-2.2%) | improved |
| Reload | Settled reload API statements | 61 stmts | 49 stmts | -12 (-19.7%) | improved |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,391 B | -2 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 584 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 14,219,925 B | 14,220,409 B | +484 (+0%) | unchanged |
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

### `001-client-sqlite-set-reads` -> `002-heads-only-document-probe`

Heads-only rows for the launch document probe. Revisions: `d7d0adf0d` ->
`2b1dc380b`. Improved: **4**, Regressed: **2**, Tradeoffs: **2**.

Notes: The launch probe lists document heads (id, access epoch, access state
hash, update count) instead of full rows, and the API skips the link-set read
and the linked containers' access walk for a heads lane. A settled reload at
100 documents returns 23,899 B instead of 71,238 B in 49 API statements
instead of 61. The canaries' whole saving is in the restart canary (62,427 B
to 43,266 B). The one extra canary request is the persisted pane restart
measuring 10 instead of 9: the documented race in which Explorer opens before
the initial probe settles, inside its ceiling of 11 and seen at both counts
before this change. The sweep ran beside another session's test suites, so the
lock-hold timing row measures that load.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 251 reqs | 252 reqs | +1 (+0.4%) | REGRESSED |
| Wire | Canary response bytes | 1,289,682 B | 1,269,243 B | -20,439 (-1.6%) | improved |
| Client SQLite | Canary SQLite max lock hold | 47.2 ms | 52 ms | +4.8 (+10.2%) | REGRESSED |
| Reload | Settled reload response bytes | 71,238 B | 23,899 B | -47,339 (-66.5%) | improved |
| Reload | Settled reload PG bytes returned | 587,356 B | 574,411 B | -12,945 (-2.2%) | improved |
| Reload | Settled reload API statements | 61 stmts | 49 stmts | -12 (-19.7%) | improved |

**Tradeoffs:**

- **Wire** regressed (Canary requests: +1 reqs (+0.4%)) while **Wire**,
  **Reload** improved (Settled reload response bytes: -47339 B (-66.5%);
  Settled reload API statements: -12 stmts (-19.7%); Settled reload PG bytes
  returned: -12945 B (-2.2%))
- **Client SQLite** regressed (Canary SQLite max lock hold: +4.8 ms (+10.2%))
  while **Wire**, **Reload** improved (Settled reload response bytes: -47339 B
  (-66.5%); Settled reload API statements: -12 stmts (-19.7%); Settled reload
  PG bytes returned: -12945 B (-2.2%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,366 | 59 | 2,746 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,451 | 531,031 | 38,449 | 6 | 2,534 | 139 | 4,784 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 9,443 | 526 | 21,631 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 1,036 | 63 | 1,604 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,610 | 80 | 3,584 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,440 | 156 | 5,199 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,821 | 40,653 | 5,459 | 1 | 1,886 | 89 | 3,367 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 3,054 | 126 | 8,042 |
| `PaneRestartRequestVolume` | 37 | 14,528 | 43,266 | 1,909 | 0 | 7,421 | 375 | 21,979 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 293 | 2 | 1,485,232 | 2,954,522 | 7,214 | 408 | 12,484 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,928 | 3,850,904 | 13,119 | 728 | 24,358 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,950 | 3,316,154 | 5,959 | 300 | 12,437 |
| `deviceFirstCatchUp` | 279 | 2 | 2,176,882 | 1,874,239 | 8,504 | 456 | 17,718 |
| `documentPurge` | 405 | 8 | 2,574,288 | 4,298,618 | 10,761 | 627 | 21,957 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,162 | 140 | 2,988 |
| `groupShrinkCarry` | 1,039 | 19 | 4,166,860 | 16,468,141 | 28,994 | 1,981 | 61,880 |
| `multiLinkDocument` | 270 | 6 | 1,373,628 | 3,555,520 | 7,398 | 497 | 15,695 |
| `nestedTree` | 496 | 13 | 2,004,846 | 8,151,897 | 13,710 | 919 | 28,175 |
| `realtimeHints` | 188 | 3 | 1,602,810 | 1,138,947 | 5,875 | 348 | 10,989 |
| `rotationHistory` | 466 | 11 | 1,742,791 | 7,384,368 | 11,593 | 762 | 24,322 |
| `stagedBaseline` | 113 | 3 | 37,029,050 | 73,672,454 | 3,239 | 172 | 5,858 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 228 | 39 | 392 | 10,078 | 377,411 |
| 10 | 1 | settled | 2 | 140 | 31 | 97 | 4,674 | 314,417 |
| 13 | 1 | peer-edited | 12 | 482 | 268 | 775 | 75,256 | 1,582,950 |
| 100 | 10 | first | 3 | 537 | 65 | 2,561 | 71,055 | 651,354 |
| 100 | 10 | settled | 2 | 206 | 49 | 161 | 23,899 | 574,411 |
| 103 | 10 | peer-edited | 12 | 498 | 286 | 884 | 94,498 | 1,842,933 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 15.9 | 12.5 | 10 | 17 | 115,391 |
| 100 | revalidation | 16.7 | 10.9 | 10 | 17 | 115,391 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 342 | 2,500,009 | 578 | 1,188 |
| `group-share` | 4 | 3 | 8 | 0 | 342 | 2,499,571 | 578 | 1,158 |
| `group-shrink` | 1 | 3 | 10 | 1 | 583 | 4,754,905 | 934 | 2,778 |
| `group-shrink` | 4 | 3 | 10 | 1 | 584 | 5,126,298 | 932 | 1,787 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 349 | 3,171,940 | 489 | 852 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 371 | 4,215,820 | 504 | 1,029 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 358 | 3,576,038 | 566 | 997 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 360 | 3,802,772 | 573 | 1,025 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 265 | 2,536,074 | 483 | 954 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 275 | 3,233,601 | 500 | 1,040 |
| `subtree-move` | 1 | 3 | 5 | 0 | 171 | 1,531,567 | 330 | 534 |
| `subtree-move` | 4 | 3 | 5 | 0 | 171 | 1,832,795 | 330 | 641 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,366 | 12,416,718 | 2,857 | 3,039 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 14,220,409 | 2,879 | 3,417 |
| `roster-vouched-share` | 1 | 3 | 20 | 0 | 587 | 4,719,112 | 852 | 1,347 |
| `roster-vouched-share` | 4 | 3 | 20 | 0 | 586 | 5,389,480 | 855 | 1,382 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 95 | 224 | 163 |
| `seed-history` | 5 | no | — | 4 | 95 | 224 | 506.9 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 100 | 372 | 48.9 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 101 | 372 | 333.9 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,403 | 75.8 |
| `fresh-reader-sync` | 5 | no | — | 30 | 601 | 1,403 | 78.5 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 100 | 456 | 37.7 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 101 | 456 | 270 |
