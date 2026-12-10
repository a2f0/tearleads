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
| `003-device-chain-reads` | checkpoint | `464f440a2` | #3841 | — | Claude Fable 5.2 (low) | Sign-in probes its device chain head | 7 improved, 1 regressed, 1 tradeoffs |
| `004-client-read-models` | checkpoint | `f29be1079` | #3843 | — | Claude Fable 5.2 (low) | Client read models and keying reads in one statement | 6 improved, 4 regressed, 2 tradeoffs |
| `005-device-chain-progress` | checkpoint | `e1a8a7395` | #3844 | — | Claude Fable 5.2 (low) | New installs read chain and keys together; chains stored | 4 improved, 6 regressed, 3 tradeoffs |
| `006-memberships-revision` | checkpoint | `624004483` | #3845 | — | Claude Fable 5.2 (low) | Unchanged reconnects skip the memberships read | 2 improved, 1 regressed, 1 tradeoffs |
| `007-final` | final | `7fa33112d` | — | — | Claude Fable 5.2 (low) | Final sweep on clean main | 6 improved, 1 regressed, 1 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `007-final`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 180 indexes | 180 indexes | 0 | unchanged |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 67 tables | 67 tables | 0 | unchanged |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 3 fields | 0 | unchanged |
| Schema | Drifted canary ceilings | 18 phases | 15 phases | -3 (-16.7%) | improved |
| Wire | Canary requests | 212 reqs | 197 reqs | -15 (-7.1%) | improved |
| Wire | Canary request bytes | 2,049,035 B | 2,045,697 B | -3,338 (-0.2%) | unchanged |
| Wire | Canary response bytes | 1,471,917 B | 1,346,518 B | -125,399 (-8.5%) | improved |
| Wire | Canary redundant response bytes | 128,875 B | 87,807 B | -41,068 (-31.9%) | improved |
| Wire | Exact-head policy re-reads | 11 reads | 9 reads | -2 (-18.2%) | improved |
| API DB | Canary API SQL statements | 27,940 stmts | 27,541 stmts | -399 (-1.4%) | improved |
| API DB | Canary API in-tx statements | 22,275 stmts | 21,989 stmts | -286 (-1.3%) | improved |
| API DB | Canary API lock-hold statements | 15,941 stmts | 15,917 stmts | -24 (-0.2%) | unchanged |
| API DB | Canary API pure read repeats | 1,218 repeats | 1,218 repeats | 0 | unchanged |
| Client SQLite | Canary client SQLite statements | 82,151 stmts | 73,983 stmts | -8,168 (-9.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,852 stmts | 9,062 stmts | -790 (-8%) | improved |
| Client SQLite | Canary SQLite total duration | 15,862.1 ms | 14,452.8 ms | -1,409.3 (-8.9%) | improved |
| Client SQLite | Canary SQLite max lock hold | 53.3 ms | 48.5 ms | -4.8 (-9%) | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 2 queries | 2 queries | 0 | unchanged |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,072 reqs | 3,934 reqs | -138 (-3.4%) | improved |
| Scenarios | Bob-and-Alice API statements | 99,731 stmts | 96,507 stmts | -3,224 (-3.2%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 5,388 repeats | 5,317 repeats | -71 (-1.3%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 229,608 stmts | 218,683 stmts | -10,925 (-4.8%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 342,925 B | 342,928 B | +3 (+0%) | unchanged |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 99 stmts | 95 stmts | -4 (-4%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 76,661 B | 76,653 B | -8 (0%) | unchanged |
| Rotations | Rotation group-shrink PG statements | 575 stmts | 575 stmts | 0 | unchanged |
| Rotations | Rotation fresh-reader requests | 29 reqs | 29 reqs | 0 | unchanged |
| Rotations | Rotation fresh-reader PG bytes returned | 7,039,133 B | 6,952,612 B | -86,521 (-1.2%) | improved |
| Baselines | Baseline first-unlink PG statements | 56 stmts | 56 stmts | 0 | unchanged |
| Hydration | Cold folder pull requests | 23 reqs | 23 reqs | 0 | unchanged |
| Hydration | Cold folder pull serial requests | 18 reqs | 17 reqs | -1 (-5.6%) | improved |
| Hydration | Cold folder pull wall time | 8,931 ms | 8,004 ms | -927 (-10.4%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,590,635 B | 2,590,850 B | +215 (+0%) | unchanged |
| Hydration | Cold folder pull PG statements | 958.5 stmts | 398.5 stmts | -560 (-58.4%) | improved |
| Hydration | Cold folder pull PG bytes returned | 8,353,350 B | 7,782,846 B | -570,504 (-6.8%) | improved |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,404 stmts | -280 (-4.2%) | improved |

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

### `003-device-chain-reads` -> `004-client-read-models`

Client read models and keying reads in one statement. Revisions: `464f440a2`
-> `f29be1079`. Agent: Claude Fable 5.2 (low). Improved: **6**, Regressed:
**4**, Tradeoffs: **2**.

Notes: Not an idle sweep (two implementer agents were working); timing rows
follow the load. The change is client SQLite only: canary statements 78,978 to
73,750 and transaction controls 9,744 to 9,028 against checkpoint 003;
scenario client statements 229,534 to 218,665; settled reload 99 to 95; cold
pull 6,684 to 6,404. The rows that moved against it are orderings: canary
requests +1 and one more exact-head re-read; and the cold pull's 23.5 requests
and 410.5 PostgreSQL statements, where one of the two samples took an extra
request (two reruns of the hydration suite on this tree measured 23 requests
and 18 serial). Measured on the device-chain branch (#3841) plus the five
client commits, before #3841 was squashed.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 201 reqs | 202 reqs | +1 (+0.5%) | REGRESSED |
| Wire | Exact-head policy re-reads | 8 reads | 9 reads | +1 (+12.5%) | REGRESSED |
| Client SQLite | Canary client SQLite statements | 78,978 stmts | 73,750 stmts | -5,228 (-6.6%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,744 stmts | 9,028 stmts | -716 (-7.3%) | improved |
| Client SQLite | Canary SQLite total duration | 16,778.1 ms | 15,534.7 ms | -1,243.4 (-7.4%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 229,534 stmts | 218,665 stmts | -10,869 (-4.7%) | improved |
| Reload | Settled reload client SQLite | 99 stmts | 95 stmts | -4 (-4%) | improved |
| Hydration | Cold folder pull requests | 23 reqs | 23.5 reqs | +0.5 (+2.2%) | REGRESSED |
| Hydration | Cold folder pull PG statements | 398.5 stmts | 410.5 stmts | +12 (+3%) | REGRESSED |
| Hydration | Cold folder pull client SQLite | 6,684 stmts | 6,404 stmts | -280 (-4.2%) | improved |

**Tradeoffs:**

- **Wire** regressed (Canary requests: +1 reqs (+0.5%); Exact-head policy
  re-reads: +1 reads (+12.5%)) while **Client SQLite**, **Scenarios**,
  **Reload**, **Hydration** improved (Canary SQLite total duration: -1243.4 ms
  (-7.4%); Canary SQLite tx controls: -716 stmts (-7.3%); Canary client SQLite
  statements: -5228 stmts (-6.6%))
- **Hydration** regressed (Cold folder pull requests: +0.5 reqs (+2.2%); Cold
  folder pull PG statements: +12 stmts (+3%)) while **Client SQLite**,
  **Scenarios**, **Reload**, **Hydration** improved (Canary SQLite total
  duration: -1243.4 ms (-7.4%); Canary SQLite tx controls: -716 stmts (-7.3%);
  Canary client SQLite statements: -5228 stmts (-6.6%))

### `004-client-read-models` -> `005-device-chain-progress`

New installs read chain and keys together; chains stored. Revisions:
`f29be1079` -> `e1a8a7395`. Agent: Claude Fable 5.2 (low). Improved: **4**,
Regressed: **6**, Tradeoffs: **3**.

Notes: An idle sweep, the first since the baseline. The cold pull's serial
requests drop 18 to 17: a new install reads its chain and its keys together.
Stored chain progress saves bytes on restarts and cache evictions, which no
sweep suite exercises (six restart scenarios outside the sweep: device-chain
response bytes 2,271,037 to 2,107,121 over the same 94 reads). The canary rows
that moved against checkpoint 004 are one ordering pair, not this change: 2
requests, 24,547 response bytes, 18,410 redundant bytes and about 130 API
statements, the same amounts by which checkpoint 002's loaded sweep sat below
the idle baseline. Idle sweeps take the form with the two extra requests,
loaded ones the other, so compare this checkpoint's wire rows with the
baseline (canary requests 212 to 204). Measured on the client read-model
branch (#3843) plus the two device-chain commits, before #3843 was squashed.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 202 reqs | 204 reqs | +2 (+1%) | REGRESSED |
| Wire | Canary response bytes | 1,386,963 B | 1,411,510 B | +24,547 (+1.8%) | REGRESSED |
| Wire | Canary redundant response bytes | 109,761 B | 128,171 B | +18,410 (+16.8%) | REGRESSED |
| API DB | Canary API SQL statements | 27,499 stmts | 27,629 stmts | +130 (+0.5%) | REGRESSED |
| API DB | Canary API in-tx statements | 21,948 stmts | 22,075 stmts | +127 (+0.6%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 52.1 ms | 57.6 ms | +5.5 (+10.6%) | REGRESSED |
| Rotations | Rotation fresh-reader PG bytes returned | 6,963,283 B | 6,952,555 B | -10,728 (-0.2%) | improved |
| Hydration | Cold folder pull requests | 23.5 reqs | 23 reqs | -0.5 (-2.1%) | improved |
| Hydration | Cold folder pull serial requests | 18 reqs | 17 reqs | -1 (-5.6%) | improved |
| Hydration | Cold folder pull PG statements | 410.5 stmts | 398.5 stmts | -12 (-2.9%) | improved |

**Tradeoffs:**

- **Wire** regressed (Canary requests: +2 reqs (+1%); Canary response bytes:
  +24547 B (+1.8%); Canary redundant response bytes: +18410 B (+16.8%)) while
  **Rotations**, **Hydration** improved (Cold folder pull serial requests: -1
  reqs (-5.6%); Cold folder pull PG statements: -12 stmts (-2.9%); Cold folder
  pull requests: -0.5 reqs (-2.1%))
- **API DB** regressed (Canary API SQL statements: +130 stmts (+0.5%); Canary
  API in-tx statements: +127 stmts (+0.6%)) while **Rotations**, **Hydration**
  improved (Cold folder pull serial requests: -1 reqs (-5.6%); Cold folder
  pull PG statements: -12 stmts (-2.9%); Cold folder pull requests: -0.5 reqs
  (-2.1%))
- **Client SQLite** regressed (Canary SQLite max lock hold: +5.5 ms (+10.6%))
  while **Rotations**, **Hydration** improved (Cold folder pull serial
  requests: -1 reqs (-5.6%); Cold folder pull PG statements: -12 stmts
  (-2.9%); Cold folder pull requests: -0.5 reqs (-2.1%))

### `005-device-chain-progress` -> `006-memberships-revision`

Unchanged reconnects skip the memberships read. Revisions: `e1a8a7395` ->
`624004483`. Agent: Claude Fable 5.2 (low). Improved: **2**, Regressed: **1**,
Tradeoffs: **1**.

Notes: Close to idle (one agent finished a repair during it). Canary requests
204 to 201: a reconnect that holds an unchanged membership list no longer
reads it (reconnect without pending work 4 to 3 requests, after a peer folder
create 7 to 6). Restarts hold no list and read once, as before. Hub
authorization is unchanged at 10 statements for a declaration that names no
revision; one that names a revision adds the one statement the list route no
longer runs. The fresh-reader rotation's 30 requests are an ordering: three
reruns of the suite on this tree measured 29. Measured on the device-chain
store branch plus the memberships commit, before either was merged.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Wire | Canary requests | 204 reqs | 201 reqs | -3 (-1.5%) | improved |
| Wire | Exact-head policy re-reads | 9 reads | 8 reads | -1 (-11.1%) | improved |
| Rotations | Rotation fresh-reader requests | 29 reqs | 30 reqs | +1 (+3.4%) | REGRESSED |

**Tradeoffs:**

- **Rotations** regressed (Rotation fresh-reader requests: +1 reqs (+3.4%))
  while **Wire** improved (Exact-head policy re-reads: -1 reads (-11.1%);
  Canary requests: -3 reqs (-1.5%))

### `006-memberships-revision` -> `007-final`

Final sweep on clean main. Revisions: `624004483` -> `7fa33112d`. Agent:
Claude Fable 5.2 (low). Improved: **6**, Regressed: **1**, Tradeoffs: **1**.

Notes: An idle sweep on clean main after the ratchet (#3846) merged. Against
the idle baseline: 21 rows improved, none regressed. Checkpoints 001 to 004
and 006 were swept while implementer agents were building, so their timing
rows and ordering-sensitive rows (batched pulls arriving as single syncs; a
canary ordering pair two requests and about 25 KB apart) are not comparable
with this one; 005 and this snapshot are idle. Checkpoint revisions 001 to 006
are branch commits measured before their pull requests were squashed. Left
open, with reasons, in decisions/epoch-5.md: indexing only changed documents,
citing held content-key bundles (needs an OpenAPI flag-day ruling), the
per-operation directory discovery read, set reads in discovery and projection
recovery, memberships on restart, and the root-share canary ceiling (41
against 34 seen, varying with load). The unified audit draft is unpublished.

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Drifted canary ceilings | 17 phases | 15 phases | -2 (-11.8%) | improved |
| Wire | Canary requests | 201 reqs | 197 reqs | -4 (-2%) | improved |
| Wire | Canary response bytes | 1,411,589 B | 1,346,518 B | -65,071 (-4.6%) | improved |
| Wire | Canary redundant response bytes | 128,043 B | 87,807 B | -40,236 (-31.4%) | improved |
| Wire | Exact-head policy re-reads | 8 reads | 9 reads | +1 (+12.5%) | REGRESSED |
| Client SQLite | Canary SQLite max lock hold | 55.6 ms | 48.5 ms | -7.1 (-12.8%) | improved |
| Rotations | Rotation fresh-reader requests | 30 reqs | 29 reqs | -1 (-3.3%) | improved |

**Tradeoffs:**

- **Wire** regressed (Exact-head policy re-reads: +1 reads (+12.5%)) while
  **Schema**, **Wire**, **Client SQLite**, **Rotations** improved (Canary
  redundant response bytes: -40236 B (-31.4%); Canary SQLite max lock hold:
  -7.1 ms (-12.8%); Drifted canary ceilings: -2 phases (-11.8%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,216 | 36 | 2,471 |
| `DualPaneProvider.groupsRequestVolume` | 56 | 881,824 | 582,929 | 24,259 | 1 | 2,102 | 105 | 4,797 |
| `DualPaneProvider.sharing` | 29 | 133,752 | 340,773 | 11,698 | 2 | 8,144 | 410 | 21,770 |
| `ExplorerUploadRequestVolume` | 4 | 54,449 | 2,096 | 384 | 0 | 994 | 53 | 1,682 |
| `FolderMutationRequestVolume` | 20 | 142,675 | 41,705 | 23,239 | 5 | 1,452 | 59 | 3,213 |
| `GroupMutationRequestVolume` | 26 | 172,310 | 237,663 | 18,994 | 1 | 2,258 | 129 | 5,125 |
| `OrganizationBootstrapRequestVolume` | 19 | 640,323 | 38,913 | 5,266 | 0 | 1,752 | 87 | 3,443 |
| `PaneReconnectRequestVolume` | 9 | 5,005 | 60,147 | 1,482 | 0 | 2,635 | 80 | 8,371 |
| `PaneRestartRequestVolume` | 34 | 15,359 | 42,292 | 2,485 | 0 | 6,988 | 259 | 23,111 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 332 | 2 | 2,692,412 | 4,013,761 | 7,718 | 406 | 14,544 |
| `billingPurgeRecovery` | 447 | 5 | 6,152,061 | 5,393,904 | 10,922 | 557 | 24,443 |
| `concurrentFirstWriters` | 241 | 3 | 1,588,556 | 4,143,397 | 4,875 | 194 | 11,879 |
| `deviceFirstCatchUp` | 260 | 2 | 2,882,991 | 2,273,225 | 7,245 | 323 | 15,412 |
| `documentPurge` | 375 | 6 | 3,481,522 | 5,308,483 | 9,109 | 435 | 20,732 |
| `firstMemberAdd` | 48 | 0 | 983,118 | 465,799 | 1,995 | 120 | 2,879 |
| `groupShrinkCarry` | 922 | 18 | 5,488,142 | 17,825,722 | 22,952 | 1,459 | 56,534 |
| `multiLinkDocument` | 254 | 3 | 1,790,488 | 4,125,630 | 6,287 | 345 | 14,660 |
| `nestedTree` | 443 | 11 | 2,632,443 | 8,641,239 | 10,709 | 679 | 25,397 |
| `realtimeHints` | 180 | 3 | 2,119,332 | 1,375,514 | 5,140 | 261 | 9,648 |
| `rotationHistory` | 432 | 9 | 2,314,182 | 8,521,014 | 9,555 | 538 | 22,555 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 233 | 39 | 364 | 10,105 | 268,667 |
| 10 | 1 | settled | 2 | 149.5 | 31 | 76 | 4,674 | 198,326 |
| 13 | 1 | peer-edited | 9 | 455 | 177 | 725 | 97,969 | 893,789 |
| 100 | 10 | first | 3 | 540 | 65 | 2,432 | 71,289 | 531,075 |
| 100 | 10 | settled | 2 | 215 | 49 | 95 | 23,899 | 342,928 |
| 103 | 10 | peer-edited | 10 | 570 | 219 | 789 | 117,074 | 1,111,536 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 17 | 9.2 | 10 | 17 | 76,653 |
| 100 | revalidation | 17.4 | 6.9 | 10 | 17 | 76,653 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 331 | 1,605,037 | 526 | 1,016 |
| `group-share` | 4 | 3 | 8 | 0 | 331 | 1,604,991 | 526 | 988 |
| `group-shrink` | 1 | 3 | 12 | 1 | 574 | 3,149,980 | 835 | 1,262 |
| `group-shrink` | 4 | 3 | 12 | 1 | 575 | 3,531,523 | 833 | 1,266 |
| `stale-writer-repair` | 1 | 3 | 12 | 1 | 289 | 2,153,224 | 416 | 554 |
| `stale-writer-repair` | 4 | 3 | 12 | 1 | 313 | 3,328,949 | 431 | 713 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,415,879 | 514 | 787 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,647,415 | 521 | 832 |
| `grantee-subtree-repair` | 1 | 3 | 9 | 1 | 233 | 1,890,852 | 442 | 739 |
| `grantee-subtree-repair` | 4 | 3 | 9 | 1 | 243 | 2,599,743 | 459 | 920 |
| `subtree-move` | 1 | 3 | 6 | 0 | 163 | 1,228,024 | 267 | 439 |
| `subtree-move` | 4 | 3 | 6 | 0 | 163 | 1,537,536 | 267 | 563 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 619 | 5,671,811 | 2,550 | 1,876 |
| `fresh-reader-hydration` | 4 | 3 | 29 | 0 | 637 | 6,952,612 | 2,570 | 2,175 |
| `roster-vouched-share` | 1 | 3 | 10 | 0 | 176 | 854,726 | 271 | 303 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 175 | 854,413 | 271 | 273 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 85 | 209 | 130.5 |
| `seed-history` | 5 | no | — | 4 | 85 | 209 | 366.7 |
| `first-unlink-rotate` | 1 | no | keyring | 2 | 56 | 190 | 1.5 |
| `first-unlink-rotate` | 5 | no | keyring | 2 | 56 | 190 | 0.1 |
| `fresh-reader-sync` | 1 | no | — | 15 | 242 | 1,220 | 39.7 |
| `fresh-reader-sync` | 5 | no | — | 15 | 242 | 1,220 | 91.1 |
| `second-unlink-rotate` | 1 | no | keyring | 2 | 56 | 187 | 3.3 |
| `second-unlink-rotate` | 5 | no | keyring | 2 | 56 | 187 | 0.1 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 17 | 8,004 | 6,355 | 340.5 | 2,590,850 | 398.5 | 7,782,846 | 6,404 |
