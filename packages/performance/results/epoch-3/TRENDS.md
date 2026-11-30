# Performance Epoch 3: Greenfield Protocol, Database & Realtime Optimization Pass

Structured longitudinal performance snapshots capturing schema, wire, API DB,
client SQLite, query plan, multi-party scenario, and scaling probe metrics
across greenfield optimization PRs. Started 2026-11-29T18:29:52.344Z.

## Checkpoints

| Checkpoint | Kind | Revision | PR | Issues | Label | Step Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `000-baseline` | baseline | `200b32be7` | — | — | Clean main baseline (200b32be7) | Epoch baseline |
| `001-client-sqlite-set-reads` | checkpoint | `d7d0adf0d` | #3470 | — | Client SQLite set reads and no-op skips | 5 improved, 0 regressed, 0 tradeoffs |
| `002-heads-only-document-probe` | checkpoint | `2b1dc380b` | #3472 | — | Heads-only rows for the launch document probe | 4 improved, 2 regressed, 2 tradeoffs |
| `003-api-create-read-backs` | checkpoint | `73daed494` | #3478 | — | API create and registration read-backs | 9 improved, 2 regressed, 1 tradeoffs |
| `004-final` | final | `8e1d8e757` | #3481 | — | Epoch 3 final sweep | 3 improved, 0 regressed, 0 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `004-final`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 190 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 66 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 21 phases | 15 phases | -6 (-28.6%) | improved |
| Wire | Canary requests | 251 reqs | 251 reqs | 0 | unchanged |
| Wire | Canary request bytes | 1,604,513 B | 1,605,449 B | +936 (+0.1%) | unchanged |
| Wire | Canary response bytes | 1,289,682 B | 1,269,879 B | -19,803 (-1.5%) | improved |
| Wire | Canary redundant response bytes | 113,478 B | 113,157 B | -321 (-0.3%) | unchanged |
| Wire | Exact-head policy re-reads | 18 reads | 18 reads | 0 | unchanged |
| API DB | Canary API SQL statements | 30,908 stmts | 28,970 stmts | -1,938 (-6.3%) | improved |
| API DB | Canary API in-tx statements | 25,713 stmts | 23,834 stmts | -1,879 (-7.3%) | improved |
| API DB | Canary API lock-hold statements | 18,160 stmts | 16,304 stmts | -1,856 (-10.2%) | improved |
| API DB | Canary API pure read repeats | 1,613 repeats | 1,463 repeats | -150 (-9.3%) | improved |
| Client SQLite | Canary client SQLite statements | 80,405 stmts | 73,263 stmts | -7,142 (-8.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,686 stmts | 9,156 stmts | -530 (-5.5%) | improved |
| Client SQLite | Canary SQLite total duration | 12,538.5 ms | 11,250.9 ms | -1,287.6 (-10.3%) | improved |
| Client SQLite | Canary SQLite max lock hold | 71.2 ms | 48.4 ms | -22.8 (-32%) | improved |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 3 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,322 reqs | 4,316 reqs | -6 (-0.1%) | unchanged |
| Scenarios | Bob-and-Alice API statements | 118,395 stmts | 114,452 stmts | -3,943 (-3.3%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,316 repeats | 6,952 repeats | -364 (-5%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 268,653 stmts | 238,758 stmts | -29,895 (-11.1%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 71,238 B | 23,899 B | -47,339 (-66.5%) | improved |
| Reload | Settled reload PG bytes returned | 587,356 B | 574,411 B | -12,945 (-2.2%) | improved |
| Reload | Settled reload API statements | 61 stmts | 49 stmts | -12 (-19.7%) | improved |
| Reload | Settled reload client SQLite | 161 stmts | 161 stmts | 0 | unchanged |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,393 B | 115,392 B | -1 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 584 stmts | 573 stmts | -11 (-1.9%) | improved |
| Rotations | Rotation fresh-reader requests | 57 reqs | 57 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 14,219,925 B | 14,220,291 B | +366 (+0%) | unchanged |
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

### `003-api-create-read-backs` -> `004-final`

Epoch 3 final sweep. Revisions: `73daed494` -> `8e1d8e757`. Improved: **3**,
Regressed: **0**, Tradeoffs: **0**.

Notes: Epoch 3 final: clean main at the ceiling ratchet's merge (#3480), swept
on an idle machine. Against the baseline: 6.3% fewer canary API statements and
10.2% fewer under a lock, 8.9% fewer client SQLite statements (11.1% across
the scenarios), and a settled reload at 100 documents returns 23,899 B where
it returned 71,238 B, in 49 API statements where it took 61. The baseline was
also swept idle, so the client SQLite timing rows compare. Since 003, the
memo-input hardening (#3479) moved no count, and the ratchet (#3480) left 15
canary phases above their measurement where 21 were: eight keep one request
for an ordering a document or the test names, and seven have byte headroom
only. The fresh-reader rotation takes one of two orderings from run to run, 57
or 58 requests: the extra organization-policy read returns 45 KB from
PostgreSQL, 0.32% of the row. A first closing sweep, taken at #3479 before the
ratchet merged, measured 14,265,602 B and this one 14,220,291 B, and three
reruns of the rotation suite at that revision gave the higher figure once and
the lower twice. The byte row is no longer compared between two snapshots
whose hydrations are one request apart, in any comparison, and a request row
beside it shows which ordering a snapshot took. The two client SQLite timing
rows that improve from 003 to this snapshot measure the load 003 was swept
under, not a change. Left for a later pass: the audit's unimplemented
proposals, the policy read that returns 45 KB from PostgreSQL to send 300 B,
and a settled reload that reads 574 KB from PostgreSQL to send 24 KB.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Drifted canary ceilings | 21 phases | 15 phases | -6 (-28.6%) | improved |
| Client SQLite | Canary SQLite total duration | 12,765.5 ms | 11,250.9 ms | -1,514.6 (-11.9%) | improved |
| Client SQLite | Canary SQLite max lock hold | 62.9 ms | 48.4 ms | -14.5 (-23.1%) | improved |

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,293 | 51 | 2,704 |
| `DualPaneProvider.groupsRequestVolume` | 75 | 681,280 | 531,670 | 38,514 | 6 | 2,409 | 124 | 4,828 |
| `DualPaneProvider.sharing` | 42 | 104,424 | 322,169 | 32,107 | 2 | 8,960 | 485 | 22,037 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 975 | 57 | 1,602 |
| `FolderMutationRequestVolume` | 24 | 114,602 | 44,701 | 8,832 | 6 | 1,531 | 72 | 3,543 |
| `GroupMutationRequestVolume` | 31 | 165,104 | 229,222 | 24,168 | 3 | 2,304 | 146 | 5,194 |
| `OrganizationBootstrapRequestVolume` | 21 | 485,821 | 40,653 | 5,459 | 1 | 1,730 | 75 | 3,365 |
| `PaneReconnectRequestVolume` | 17 | 5,127 | 56,025 | 1,784 | 0 | 2,886 | 115 | 8,023 |
| `PaneRestartRequestVolume` | 36 | 14,533 | 43,263 | 1,909 | 0 | 6,882 | 338 | 21,967 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 290 | 2 | 1,485,232 | 2,936,484 | 6,928 | 380 | 12,468 |
| `billingPurgeRecovery` | 472 | 11 | 4,352,972 | 3,850,920 | 12,535 | 673 | 24,355 |
| `concurrentFirstWriters` | 254 | 3 | 1,179,950 | 3,316,157 | 5,764 | 281 | 12,441 |
| `deviceFirstCatchUp` | 276 | 2 | 2,175,730 | 1,864,853 | 8,020 | 410 | 17,705 |
| `documentPurge` | 406 | 8 | 2,574,593 | 4,307,422 | 10,320 | 580 | 21,976 |
| `firstMemberAdd` | 49 | 0 | 759,613 | 349,069 | 2,024 | 128 | 2,988 |
| `groupShrinkCarry` | 1,039 | 19 | 4,166,884 | 16,468,173 | 28,342 | 1,928 | 61,930 |
| `multiLinkDocument` | 270 | 6 | 1,373,728 | 3,555,556 | 7,169 | 476 | 15,695 |
| `nestedTree` | 494 | 13 | 1,987,058 | 8,036,406 | 13,347 | 884 | 28,102 |
| `realtimeHints` | 187 | 3 | 1,602,426 | 1,138,650 | 5,560 | 316 | 10,990 |
| `rotationHistory` | 466 | 11 | 1,742,803 | 7,384,396 | 11,316 | 737 | 24,259 |
| `stagedBaseline` | 113 | 3 | 37,029,050 | 73,672,454 | 3,127 | 159 | 5,849 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 267 | 39 | 392 | 10,078 | 377,423 |
| 10 | 1 | settled | 2 | 179 | 31 | 97 | 4,674 | 314,427 |
| 13 | 1 | peer-edited | 12 | 507 | 268 | 775 | 75,256 | 1,582,980 |
| 100 | 10 | first | 3 | 577 | 65 | 2,561 | 71,055 | 651,356 |
| 100 | 10 | settled | 2 | 245 | 49 | 161 | 23,899 | 574,411 |
| 103 | 10 | peer-edited | 12 | 556 | 286 | 884 | 94,498 | 1,842,962 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 18.7 | 6.3 | 10 | 17 | 115,392 |
| 100 | revalidation | 18.4 | 6.9 | 10 | 17 | 115,392 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 335 | 2,428,880 | 578 | 1,144 |
| `group-share` | 4 | 3 | 8 | 0 | 335 | 2,428,502 | 578 | 1,112 |
| `group-shrink` | 1 | 3 | 10 | 1 | 572 | 4,641,598 | 934 | 1,493 |
| `group-shrink` | 4 | 3 | 10 | 1 | 573 | 5,013,206 | 932 | 1,569 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 347 | 3,171,136 | 500 | 764 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 369 | 4,215,256 | 504 | 879 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 354 | 3,518,519 | 566 | 907 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 356 | 3,745,336 | 573 | 960 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 262 | 2,521,173 | 483 | 765 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 272 | 3,218,793 | 500 | 943 |
| `subtree-move` | 1 | 3 | 5 | 0 | 170 | 1,517,257 | 330 | 485 |
| `subtree-move` | 4 | 3 | 5 | 0 | 170 | 1,818,520 | 330 | 582 |
| `fresh-reader-hydration` | 1 | 3 | 58 | 0 | 1,373 | 12,462,243 | 2,888 | 2,771 |
| `fresh-reader-hydration` | 4 | 3 | 57 | 0 | 1,370 | 14,220,291 | 2,879 | 2,978 |
| `roster-vouched-share` | 1 | 3 | 20 | 0 | 589 | 4,763,625 | 852 | 1,148 |
| `roster-vouched-share` | 4 | 3 | 20 | 0 | 585 | 5,375,458 | 855 | 1,200 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 90 | 224 | 117.1 |
| `seed-history` | 5 | no | — | 4 | 90 | 224 | 500.4 |
| `first-unlink-rotate` | 1 | no | inline | 4 | 98 | 372 | 29.7 |
| `first-unlink-rotate` | 5 | no | inline | 4 | 99 | 372 | 405.7 |
| `fresh-reader-sync` | 1 | no | — | 30 | 601 | 1,403 | 17.1 |
| `fresh-reader-sync` | 5 | no | — | 30 | 601 | 1,403 | 160.4 |
| `second-unlink-rotate` | 1 | no | inline | 4 | 98 | 456 | 37.7 |
| `second-unlink-rotate` | 5 | no | inline | 4 | 99 | 456 | 188 |
