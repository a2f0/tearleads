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
| `003-batch-document-pulls` | checkpoint | `04e5db5d9` | #3523 | #3498, #3500 | Batch read-only document pulls & 32-way metadata pool | 15 improved, 1 regressed, 1 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `003-batch-document-pulls`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 68 tables | +2 (+3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 16 phases | +1 (+6.7%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 204 reqs | -47 (-18.7%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,608,136 B | +2,436 (+0.2%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,144,775 B | -124,513 (-9.8%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 68,563 B | -44,529 (-39.4%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,506 stmts | -2,519 (-8.7%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,420 stmts | -2,442 (-10.2%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,379 stmts | -925 (-5.7%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,221 repeats | -243 (-16.6%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 72,483 stmts | -1,128 (-1.5%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,940 stmts | -242 (-2.6%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 11,885.7 ms | -345.7 (-2.8%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 50.8 ms | 0 | unchanged |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,613 reqs | -851 (-19.1%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 97,853 stmts | -20,258 (-17.2%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,284 repeats | -1,948 (-26.9%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 234,964 stmts | -8,655 (-3.6%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,899 B | 0 | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,498 B | -233,887 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 189 stmts | +28 (+17.4%) | REGRESSED |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,855 B | -39,536 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 32 reqs | -28 (-46.7%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,634,231 B | -8,116,766 (-55%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 23 reqs | -156 (-87.2%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 20 reqs | -37 (-64.9%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 11,026 ms | -13,177.5 (-54.4%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,058,568 B | -394,749 (-16.1%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 999.5 stmts | -2,941 (-74.6%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 7,273,110 B | -23,936,177 (-76.7%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 7,629 stmts | -534 (-6.5%) | improved |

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

### `002-batch-writer-projections` -> `003-batch-document-pulls`

Batch read-only document pulls & 32-way metadata pool. Revisions: `ae46e3c2c`
-> `04e5db5d9`. Improved: **15**, Regressed: **1**, Tradeoffs: **1**.

Notes: Batched read-only document pulls (POST /documents/pulls/query up to 32
unique documents per snapshot, DocumentPullBatchCoalescer with zero-timer
worker-slot accounting and per-item describeErrorResponse parity,
METADATA_SYNC_CONCURRENCY = 32, and batched API
head/KEK/bundle/upper-bound/baseline/null-frontier
candidate/byte-floor/page-row SQL reads). Resolves #3498 and #3500: 54-folder
cold hydration drops from 73 to 23 HTTP requests (-68.5%, -87.2% vs 179
baseline), 31.5 -> 20 serial requests (-36.5%, -64.9% vs 57 baseline), 15.6 s
-> 11.0 s wall time at 300ms RTT (-29.5%, -54.4% vs 24.2 s baseline), 2,199.5
-> 999.5 PG statements (-54.6%, -74.6% vs 3,940.5 baseline), and 10.33 MB ->
7.27 MB PG bytes returned (-29.6%, -76.7% vs 31.21 MB baseline). Bob-and-Alice
HTTP requests drop -125 (-851 / -19.1% vs baseline, API statements -2,817 /
-20,258 vs baseline), rotation fresh-reader requests drop 37 -> 32 (-46.7% vs
baseline), and canary requests drop 211 -> 204 (-18.7% vs baseline). Minor +74
(+1.0%) cold-pull client SQLite statements (7,555 -> 7,629, still -534 / -6.5%
vs 8,163 baseline) from 32 concurrent metadata planners reading unprimed
checkpoints before batch persistence (addressed in E4-D2).

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Drifted canary ceilings | 18 phases | 16 phases | -2 (-11.1%) | improved |
| Wire | Canary requests | 211 reqs | 204 reqs | -7 (-3.3%) | improved |
| Wire | Canary redundant response bytes | 69,927 B | 68,563 B | -1,364 (-2%) | improved |
| API DB | Canary API SQL statements | 26,671 stmts | 26,506 stmts | -165 (-0.6%) | improved |
| API DB | Canary API in-tx statements | 21,587 stmts | 21,420 stmts | -167 (-0.8%) | improved |
| API DB | Canary API lock-hold statements | 15,501 stmts | 15,379 stmts | -122 (-0.8%) | improved |
| Scenarios | Bob-and-Alice HTTP requests | 3,738 reqs | 3,613 reqs | -125 (-3.3%) | improved |
| Scenarios | Bob-and-Alice API statements | 100,670 stmts | 97,853 stmts | -2,817 (-2.8%) | improved |
| Rotations | Rotation fresh-reader requests | 37 reqs | 32 reqs | -5 (-13.5%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 6,872,970 B | 6,634,231 B | -238,739 (-3.5%) | improved |
| Hydration | Cold folder pull requests | 73 reqs | 23 reqs | -50 (-68.5%) | improved |
| Hydration | Cold folder pull serial requests | 31.5 reqs | 20 reqs | -11.5 (-36.5%) | improved |
| Hydration | Cold folder pull wall time | 15,637.5 ms | 11,026 ms | -4,611.5 (-29.5%) | improved |
| Hydration | Cold folder pull PG statements | 2,199.5 stmts | 999.5 stmts | -1,200 (-54.6%) | improved |
| Hydration | Cold folder pull PG bytes returned | 10,329,296 B | 7,273,110 B | -3,056,186 (-29.6%) | improved |
| Hydration | Cold folder pull client SQLite | 7,555 stmts | 7,629 stmts | +74 (+1%) | REGRESSED |

**Tradeoffs:**

- **Hydration** regressed (Cold folder pull client SQLite: +74 stmts (+1%))
  while **Schema**, **Wire**, **API DB**, **Scenarios**, **Rotations**,
  **Hydration** improved (Cold folder pull requests: -50 reqs (-68.5%); Cold
  folder pull PG statements: -1200 stmts (-54.6%); Cold folder pull serial
  requests: -11.5 reqs (-36.5%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,199 | 38 | 2,666 |
| `DualPaneProvider.groupsRequestVolume` | 56 | 681,441 | 489,680 | 22,899 | 1 | 2,098 | 104 | 4,688 |
| `DualPaneProvider.sharing` | 29 | 105,786 | 271,023 | 10,891 | 1 | 8,240 | 407 | 21,843 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 949 | 53 | 1,608 |
| `FolderMutationRequestVolume` | 22 | 116,637 | 37,451 | 7,359 | 5 | 1,461 | 62 | 3,604 |
| `GroupMutationRequestVolume` | 27 | 165,192 | 213,307 | 18,373 | 0 | 2,190 | 129 | 5,076 |
| `OrganizationBootstrapRequestVolume` | 19 | 485,640 | 38,454 | 5,266 | 0 | 1,664 | 66 | 3,230 |
| `PaneReconnectRequestVolume` | 12 | 5,117 | 50,979 | 1,482 | 0 | 2,468 | 85 | 7,988 |
| `PaneRestartRequestVolume` | 34 | 13,765 | 41,705 | 1,909 | 0 | 6,237 | 277 | 21,780 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 251 | 2 | 1,486,682 | 2,815,319 | 6,068 | 293 | 12,326 |
| `billingPurgeRecovery` | 374 | 11 | 4,360,444 | 3,585,962 | 10,583 | 515 | 24,057 |
| `concurrentFirstWriters` | 205 | 3 | 1,182,090 | 3,180,343 | 4,829 | 194 | 12,288 |
| `deviceFirstCatchUp` | 230 | 2 | 2,173,258 | 1,696,612 | 6,971 | 312 | 16,896 |
| `documentPurge` | 341 | 8 | 2,578,179 | 4,080,225 | 9,026 | 437 | 21,885 |
| `firstMemberAdd` | 40 | 0 | 759,767 | 327,461 | 1,904 | 113 | 2,912 |
| `groupShrinkCarry` | 869 | 19 | 4,203,198 | 15,326,378 | 23,610 | 1,460 | 61,038 |
| `multiLinkDocument` | 230 | 6 | 1,376,305 | 3,463,881 | 6,330 | 357 | 15,647 |
| `nestedTree` | 424 | 13 | 2,006,889 | 7,591,997 | 11,176 | 682 | 27,670 |
| `realtimeHints` | 168 | 3 | 1,607,263 | 1,049,609 | 5,025 | 258 | 10,776 |
| `rotationHistory` | 390 | 11 | 1,746,481 | 7,047,239 | 9,633 | 540 | 23,649 |
| `stagedBaseline` | 91 | 3 | 37,029,686 | 73,594,068 | 2,698 | 123 | 5,820 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 256 | 39 | 402 | 10,078 | 266,171 |
| 10 | 1 | settled | 2 | 168.5 | 31 | 107 | 4,674 | 196,493 |
| 13 | 1 | peer-edited | 10 | 482 | 230 | 785 | 69,914 | 952,644 |
| 100 | 10 | first | 3 | 497 | 65 | 2,589 | 71,055 | 527,172 |
| 100 | 10 | settled | 2 | 281 | 49 | 189 | 23,899 | 340,498 |
| 103 | 10 | peer-edited | 10 | 510 | 248 | 912 | 89,156 | 1,096,657 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 20 | 7.1 | 10 | 17 | 75,855 |
| 100 | revalidation | 18.5 | 6.6 | 10 | 17 | 75,855 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 330 | 1,560,499 | 587 | 1,114 |
| `group-share` | 4 | 3 | 8 | 0 | 330 | 1,560,099 | 587 | 1,130 |
| `group-shrink` | 1 | 3 | 9 | 1 | 562 | 3,099,456 | 917 | 1,484 |
| `group-shrink` | 4 | 3 | 9 | 1 | 563 | 3,470,873 | 915 | 1,690 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 324 | 2,195,200 | 496 | 740 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 346 | 3,238,100 | 502 | 808 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,391,234 | 566 | 964 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,617,584 | 573 | 939 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 238 | 1,809,255 | 483 | 757 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 248 | 2,506,241 | 500 | 887 |
| `subtree-move` | 1 | 3 | 5 | 0 | 162 | 1,177,788 | 347 | 478 |
| `subtree-move` | 4 | 3 | 5 | 0 | 162 | 1,478,825 | 347 | 569 |
| `fresh-reader-hydration` | 1 | 3 | 31 | 0 | 769 | 5,445,574 | 2,677 | 1,957 |
| `fresh-reader-hydration` | 4 | 3 | 32 | 0 | 805 | 6,634,231 | 2,697 | 2,205 |
| `roster-vouched-share` | 1 | 3 | 12 | 0 | 288 | 1,287,158 | 543 | 445 |
| `roster-vouched-share` | 4 | 3 | 11 | 0 | 234 | 1,047,500 | 518 | 424 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 87 | 224 | 141.4 |
| `seed-history` | 5 | no | — | 4 | 87 | 224 | 349.4 |
| `first-unlink-rotate` | 1 | no | inline | 3 | 87 | 375 | 22.5 |
| `first-unlink-rotate` | 5 | no | inline | 3 | 88 | 375 | 76.2 |
| `fresh-reader-sync` | 1 | no | — | 16 | 313 | 1,381 | 51.6 |
| `fresh-reader-sync` | 5 | no | — | 17 | 337 | 1,381 | 196.3 |
| `second-unlink-rotate` | 1 | no | inline | 3 | 88 | 454 | 22.3 |
| `second-unlink-rotate` | 5 | no | inline | 3 | 89 | 454 | 18.1 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 23 | 20 | 11,026 | 9,246.5 | 1,050 | 2,058,568 | 999.5 | 7,273,110 | 7,629 |
