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
| `003-api-create-read-backs` | checkpoint | `73daed494` | — | — | API create and registration read-backs | 9 improved, 2 regressed, 1 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `003-api-create-read-backs`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 66 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 21 phases | 21 phases | 0 | unchanged |
| Wire | Canary requests | 251 reqs | 251 reqs | 0 | unchanged |
| Wire | Canary request bytes | 1,604,513 B | 1,605,791 B | +1,278 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,289,682 B | 1,268,601 B | -21,081 (-1.6%) | improved |
| Wire | Canary redundant response bytes | 113,478 B | 113,027 B | -451 (-0.4%) | unchanged |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 30,908 stmts | 29,004 stmts | -1,904 (-6.2%) | improved |
| API DB | Canary API in-tx statements | 25,713 stmts | 23,864 stmts | -1,849 (-7.2%) | improved |
| API DB | Canary API lock-hold statements | 18,160 stmts | 16,304 stmts | -1,856 (-10.2%) | improved |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,463 repeats | -150 (-9.3%) | improved |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 73,549 stmts | -6,856 (-8.5%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,200 stmts | -486 (-5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 12,765.5 ms | +227 (+1.8%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 62.9 ms | -8.3 (-11.7%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,324 reqs | +2 (+0%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 114,548 stmts | -3,847 (-3.2%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 6,961 repeats | -355 (-4.9%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 239,037 stmts | -29,616 (-11%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 71,238 B | 23,899 B | -47,339 (-66.5%) | improved |
| Reload | Settled reload PG bytes returned | 587,356 B | 574,409 B | -12,947 (-2.2%) | improved |
| Reload | Settled reload API statements | 61 stmts | 49 stmts | -12 (-19.7%) | improved |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,393 B | 0 | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 573 stmts | -11 (-1.9%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,219,925 B | 14,220,481 B | +556 (+0%) | unchanged |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 99 stmts | -2 (-2%) | improved |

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
rows compare. Re-extracted on 2026-11-29 from the same saved sweep to add the
PostgreSQL byte rows; the measurements are unchanged and recordedAt is the
re-extraction.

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

### `002-heads-only-document-probe` -> `003-api-create-read-backs`

API create and registration read-backs. Revisions: `2b1dc380b` -> `73daed494`.
Improved: **9**, Regressed: **2**, Tradeoffs: **1**.

Notes: API-only: this change sends and returns the same requests and bytes.
The canaries' one request fewer is the persisted pane restart back at 9 from
10, the race named in 002's note. The bootstrap canary's 171 B more sent and
639 B fewer returned is a second startup ordering: its three document queries
measure 1,104 B out and 3,726 B back or 1,275 B and 3,087 B from run to run of
one revision (three and two of five runs after this change). The scenarios'
request and byte totals move with how their concurrent clients interleave
(between 4,318 and 4,324 requests across this epoch's four sweeps). A write
transaction reuses rows it inserted or holds locked instead of reading them
back: the manifest bundle it stored, the principal state it inserted, the user
identity row its insert returned, a created document's head, links, first key
epoch and targets, the latest key epoch under the document head lock, and the
parent container row read under the organization lock. Registration is 279
statements (324). A first candidate of this checkpoint widened every
in-transaction signer read to the full identity row, which the realtime
probe's byte row showed as 2,318 more bytes for the same ten statements;
signer, recipient, and liveness reads select the columns they did on main
again, and every PostgreSQL byte row here is flat. Another session's work
loaded the machine during the sweep, so the two timing rows measure that.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 252 reqs | 251 reqs | -1 (-0.4%) | improved |
| API DB | Canary API SQL statements | 30,790 stmts | 29,004 stmts | -1,786 (-5.8%) | improved |
| API DB | Canary API in-tx statements | 25,686 stmts | 23,864 stmts | -1,822 (-7.1%) | improved |
| API DB | Canary API lock-hold statements | 18,160 stmts | 16,304 stmts | -1,856 (-10.2%) | improved |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,463 repeats | -150 (-9.3%) | improved |
| Client SQLite | Canary SQLite total duration | 11,908.4 ms | 12,765.5 ms | +857.1 (+7.2%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 52 ms | 62.9 ms | +10.9 (+21%) | REGRESSED |
| Scenarios | Bob-and-Alice API statements | 118,528 stmts | 114,548 stmts | -3,980 (-3.4%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,338 repeats | 6,961 repeats | -377 (-5.1%) | improved |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 573 stmts | -11 (-1.9%) | improved |
| Baselines | Baseline first-unlink PG statements | 101 stmts | 99 stmts | -2 (-2%) | improved |

**Tradeoffs:**

- **Client SQLite** regressed (Canary SQLite total duration: +857.1 ms
  (+7.2%); Canary SQLite max lock hold: +10.9 ms (+21%)) while **Wire**, **API
  DB**, **Scenarios**, **Rotations**, **Baselines** improved (Canary API
  lock-hold statements: -1856 stmts (-10.2%); Canary API pure read repeats:
  -150 repeats (-9.3%); Canary API in-tx statements: -1822 stmts (-7.1%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,295 | 51 | 2,744 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,451 | 531,031 | 38,449 | 6 | 2,408 | 124 | 4,791 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 8,996 | 485 | 22,178 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 976 | 57 | 1,644 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,532 | 72 | 3,551 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,292 | 146 | 5,160 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,992 | 40,014 | 5,394 | 1 | 1,729 | 75 | 3,338 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 2,892 | 115 | 8,093 |
| `PaneRestartRequestVolume` | 36 | 14,533 | 43,263 | 1,909 | 0 | 6,884 | 338 | 22,050 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 293 | 2 | 1,485,232 | 2,954,522 | 6,965 | 380 | 12,487 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,988 | 3,850,922 | 12,535 | 673 | 24,336 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,950 | 3,316,157 | 5,764 | 281 | 12,402 |
| `deviceFirstCatchUp` | 277 | 2 | 2,176,114 | 1,873,645 | 8,047 | 412 | 17,722 |
| `documentPurge` | 406 | 8 | 2,574,593 | 4,307,422 | 10,320 | 580 | 21,963 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,024 | 128 | 2,988 |
| `groupShrinkCarry` | 1,041 | 19 | 4,184,560 | 16,530,841 | 28,399 | 1,937 | 62,016 |
| `multiLinkDocument` | 270 | 6 | 1,373,728 | 3,555,556 | 7,083 | 459 | 15,726 |
| `nestedTree` | 497 | 13 | 2,008,957 | 8,324,561 | 13,434 | 901 | 28,234 |
| `realtimeHints` | 186 | 3 | 1,602,042 | 1,138,353 | 5,534 | 314 | 10,998 |
| `rotationHistory` | 466 | 11 | 1,742,791 | 7,384,371 | 11,316 | 737 | 24,307 |
| `stagedBaseline` | 113 | 3 | 37,029,050 | 73,672,454 | 3,127 | 159 | 5,858 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 265 | 39 | 392 | 10,078 | 377,415 |
| 10 | 1 | settled | 2 | 164 | 31 | 97 | 4,674 | 314,419 |
| 13 | 1 | peer-edited | 12 | 474 | 268 | 775 | 75,256 | 1,582,975 |
| 100 | 10 | first | 3 | 544 | 65 | 2,561 | 71,055 | 651,354 |
| 100 | 10 | settled | 2 | 222 | 49 | 161 | 23,899 | 574,409 |
| 103 | 10 | peer-edited | 12 | 3,140 | 286 | 884 | 94,498 | 1,842,965 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 13.6 | 7.9 | 10 | 17 | 115,393 |
| 100 | revalidation | 13.6 | 8.2 | 10 | 17 | 115,393 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 335 | 2,428,903 | 578 | 1,205 |
| `group-share` | 4 | 3 | 8 | 0 | 335 | 2,428,528 | 578 | 1,294 |
| `group-shrink` | 1 | 3 | 10 | 1 | 572 | 4,641,777 | 934 | 1,647 |
| `group-shrink` | 4 | 3 | 10 | 1 | 573 | 5,013,206 | 932 | 1,694 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 347 | 3,171,315 | 491 | 755 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 369 | 4,215,286 | 504 | 866 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 354 | 3,518,608 | 566 | 940 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 356 | 3,745,330 | 573 | 1,034 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 262 | 2,521,270 | 483 | 825 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 272 | 3,218,821 | 500 | 952 |
| `subtree-move` | 1 | 3 | 5 | 0 | 170 | 1,517,287 | 330 | 502 |
| `subtree-move` | 4 | 3 | 5 | 0 | 170 | 1,818,519 | 330 | 571 |
| `fresh-reader-hydration` | 1 | 3 | 57 | 0 | 1,366 | 12,416,128 | 2,857 | 2,867 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 14,220,481 | 2,879 | 2,903 |
| `roster-vouched-share` | 1 | 3 | 20 | 0 | 591 | 4,666,425 | 856 | 1,180 |
| `roster-vouched-share` | 4 | 3 | 21 | 0 | 598 | 5,347,105 | 891 | 1,306 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 90 | 224 | 130 |
| `seed-history` | 5 | no | — | 4 | 90 | 224 | 374.9 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 98 | 372 | 55.5 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 99 | 372 | 292.2 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,403 | 28.6 |
| `fresh-reader-sync` | 5 | no | — | 30 | 604 | 1,382 | 56.2 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 98 | 456 | 48 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 99 | 456 | 0 |
