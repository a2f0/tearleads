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
| `004-pipeline-crawl-and-sqlite` | checkpoint | `df23140e5` | — | — | Pipeline crawl metadata, batch cross-lane projections, skip empty leaves, and trim SQLite | 14 improved, 3 regressed, 3 tradeoffs |

## Cumulative Scorecard (`000-baseline` -> `004-pipeline-crawl-and-sqlite`)

| Dimension | Metric | Baseline | Latest | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | API Postgres tables | 58 tables | 58 tables | 0 | unchanged |
| Schema | API Postgres indexes | 190 indexes | 186 indexes | -4 (-2.1%) | changed |
| Schema | API duplicate indexes | 0 indexes | 0 indexes | 0 | unchanged |
| Schema | Client SQLite tables | 66 tables | 64 tables | -2 (-3%) | changed |
| Schema | Unread 2xx OpenAPI fields | 3 fields | 5 fields | +2 (+66.7%) | REGRESSED |
| Schema | Drifted canary ceilings | 15 phases | 17 phases | +2 (+13.3%) | REGRESSED |
| Wire | Canary requests | 251 reqs | 200 reqs | -51 (-20.3%) | improved |
| Wire | Canary request bytes | 1,605,700 B | 1,606,229 B | +529 (+0%) | unchanged |
| Wire | Canary response bytes | 1,269,288 B | 1,144,847 B | -124,441 (-9.8%) | improved |
| Wire | Canary redundant response bytes | 113,092 B | 68,514 B | -44,578 (-39.4%) | improved |
| Wire | Exact-head policy re-reads | 18 reads | 7 reads | -11 (-61.1%) | improved |
| API DB | Canary API SQL statements | 29,025 stmts | 26,364 stmts | -2,661 (-9.2%) | improved |
| API DB | Canary API in-tx statements | 23,862 stmts | 21,329 stmts | -2,533 (-10.6%) | improved |
| API DB | Canary API lock-hold statements | 16,304 stmts | 15,370 stmts | -934 (-5.7%) | improved |
| API DB | Canary API pure read repeats | 1,464 repeats | 1,219 repeats | -245 (-16.7%) | improved |
| Client SQLite | Canary client SQLite statements | 73,611 stmts | 68,237 stmts | -5,374 (-7.3%) | improved |
| Client SQLite | Canary SQLite tx controls | 9,182 stmts | 8,242 stmts | -940 (-10.2%) | improved |
| Client SQLite | Canary SQLite total duration | 12,231.4 ms | 12,307.7 ms | +76.3 (+0.6%) | unchanged |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 262.1 ms | +211.3 (+415.9%) | REGRESSED |
| Plans | Postgres generic Seq Scans | 1 queries | 1 queries | 0 | unchanged |
| Plans | Postgres generic Sort plans | 3 queries | 2 queries | -1 (-33.3%) | improved |
| Plans | Postgres generic Materialize plans | 1 queries | 1 queries | 0 | unchanged |
| Scenarios | Bob-and-Alice HTTP requests | 4,464 reqs | 3,588 reqs | -876 (-19.6%) | improved |
| Scenarios | Bob-and-Alice API statements | 118,111 stmts | 98,524 stmts | -19,587 (-16.6%) | improved |
| Scenarios | Bob-and-Alice pure read repeats | 7,232 repeats | 5,329 repeats | -1,903 (-26.3%) | improved |
| Scenarios | Bob-and-Alice client SQLite | 243,619 stmts | 227,956 stmts | -15,663 (-6.4%) | improved |
| Reload | Settled reload requests (shared max tier) | 2 reqs | 2 reqs | 0 | unchanged |
| Reload | Settled reload response bytes | 23,899 B | 23,896 B | -3 (0%) | unchanged |
| Reload | Settled reload PG bytes returned | 574,385 B | 340,570 B | -233,815 (-40.7%) | improved |
| Reload | Settled reload API statements | 49 stmts | 49 stmts | 0 | unchanged |
| Reload | Settled reload client SQLite | 161 stmts | 105 stmts | -56 (-34.8%) | improved |
| Realtime | Realtime hub auth statements | 10 stmts | 10 stmts | 0 | unchanged |
| Realtime | Realtime hub auth PG bytes | 115,391 B | 75,859 B | -39,532 (-34.3%) | improved |
| Rotations | Rotation group-shrink PG statements | 573 stmts | 563 stmts | -10 (-1.7%) | improved |
| Rotations | Rotation fresh-reader requests | 60 reqs | 31 reqs | -29 (-48.3%) | improved |
| Rotations | Rotation fresh-reader PG bytes returned | 14,750,997 B | 6,621,295 B | -8,129,702 (-55.1%) | improved |
| Baselines | Baseline first-unlink PG statements | 99 stmts | 88 stmts | -11 (-11.1%) | improved |
| Hydration | Cold folder pull requests | 179 reqs | 20 reqs | -159 (-88.8%) | improved |
| Hydration | Cold folder pull serial requests | 57 reqs | 15 reqs | -42 (-73.7%) | improved |
| Hydration | Cold folder pull wall time | 24,203.5 ms | 8,063.5 ms | -16,140 (-66.7%) | improved |
| Hydration | Cold folder pull HTTP response bytes | 2,453,317 B | 2,052,319 B | -400,998 (-16.3%) | improved |
| Hydration | Cold folder pull PG statements | 3,940.5 stmts | 946.5 stmts | -2,994 (-76%) | improved |
| Hydration | Cold folder pull PG bytes returned | 31,209,287 B | 7,230,863 B | -23,978,424 (-76.8%) | improved |
| Hydration | Cold folder pull client SQLite | 8,163 stmts | 6,673 stmts | -1,490 (-18.3%) | improved |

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

### `003-batch-document-pulls` -> `004-pipeline-crawl-and-sqlite`

Pipeline crawl metadata, batch cross-lane projections, skip empty leaves, and
trim SQLite. Revisions: `04e5db5d9` -> `df23140e5`. Improved: **14**,
Regressed: **3**, Tradeoffs: **3**.

Notes: PR 5 (Fixes #3497): mid-crawl metadata sync, cross-lane batch
destination projections, hasChildContainers leaf watermarks, parallel cold
group policy page-1 prefetch, SQLite batching/indexes, and dead app
clientProjection removal

| Dimension | Metric | Before | After | Delta | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| Schema | Client SQLite tables | 68 tables | 64 tables | -4 (-5.9%) | changed |
| Schema | Drifted canary ceilings | 16 phases | 17 phases | +1 (+6.3%) | REGRESSED |
| Wire | Canary requests | 204 reqs | 200 reqs | -4 (-2%) | improved |
| API DB | Canary API SQL statements | 26,506 stmts | 26,364 stmts | -142 (-0.5%) | improved |
| Client SQLite | Canary client SQLite statements | 72,483 stmts | 68,237 stmts | -4,246 (-5.9%) | improved |
| Client SQLite | Canary SQLite tx controls | 8,940 stmts | 8,242 stmts | -698 (-7.8%) | improved |
| Client SQLite | Canary SQLite max lock hold | 50.8 ms | 262.1 ms | +211.3 (+415.9%) | REGRESSED |
| Scenarios | Bob-and-Alice HTTP requests | 3,613 reqs | 3,588 reqs | -25 (-0.7%) | improved |
| Scenarios | Bob-and-Alice API statements | 97,853 stmts | 98,524 stmts | +671 (+0.7%) | REGRESSED |
| Scenarios | Bob-and-Alice client SQLite | 234,964 stmts | 227,956 stmts | -7,008 (-3%) | improved |
| Reload | Settled reload client SQLite | 189 stmts | 105 stmts | -84 (-44.4%) | improved |
| Rotations | Rotation fresh-reader requests | 32 reqs | 31 reqs | -1 (-3.1%) | improved |
| Hydration | Cold folder pull requests | 23 reqs | 20 reqs | -3 (-13%) | improved |
| Hydration | Cold folder pull serial requests | 20 reqs | 15 reqs | -5 (-25%) | improved |
| Hydration | Cold folder pull wall time | 11,026 ms | 8,063.5 ms | -2,962.5 (-26.9%) | improved |
| Hydration | Cold folder pull PG statements | 999.5 stmts | 946.5 stmts | -53 (-5.3%) | improved |
| Hydration | Cold folder pull PG bytes returned | 7,273,110 B | 7,230,863 B | -42,247 (-0.6%) | improved |
| Hydration | Cold folder pull client SQLite | 7,629 stmts | 6,673 stmts | -956 (-12.5%) | improved |

**Tradeoffs:**

- **Schema** regressed (Drifted canary ceilings: +1 phases (+6.3%)) while
  **Wire**, **API DB**, **Client SQLite**, **Scenarios**, **Reload**,
  **Rotations**, **Hydration** improved (Settled reload client SQLite: -84
  stmts (-44.4%); Cold folder pull wall time: -2962.5 ms (-26.9%); Cold folder
  pull serial requests: -5 reqs (-25%))
- **Client SQLite** regressed (Canary SQLite max lock hold: +211.3 ms
  (+415.9%)) while **Wire**, **API DB**, **Client SQLite**, **Scenarios**,
  **Reload**, **Rotations**, **Hydration** improved (Settled reload client
  SQLite: -84 stmts (-44.4%); Cold folder pull wall time: -2962.5 ms (-26.9%);
  Cold folder pull serial requests: -5 reqs (-25%))
- **Scenarios** regressed (Bob-and-Alice API statements: +671 stmts (+0.7%))
  while **Wire**, **API DB**, **Client SQLite**, **Scenarios**, **Reload**,
  **Rotations**, **Hydration** improved (Settled reload client SQLite: -84
  stmts (-44.4%); Cold folder pull wall time: -2962.5 ms (-26.9%); Cold folder
  pull serial requests: -5 reqs (-25%))

## Latest Per-Canary Breakdown

| Canary | Reqs | Req B | Res B | Redundant B | Head Re-reads | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `DeviceFirstOfflineRequestVolume` | 0 | 0 | 0 | 0 | 0 | 1,199 | 38 | 2,525 |
| `DualPaneProvider.groupsRequestVolume` | 55 | 680,153 | 489,776 | 22,850 | 1 | 2,105 | 104 | 4,492 |
| `DualPaneProvider.sharing` | 28 | 105,383 | 270,776 | 10,891 | 1 | 8,181 | 407 | 20,689 |
| `ExplorerUploadRequestVolume` | 5 | 34,558 | 2,176 | 384 | 0 | 948 | 53 | 1,534 |
| `FolderMutationRequestVolume` | 22 | 116,637 | 37,451 | 7,359 | 5 | 1,460 | 62 | 3,369 |
| `GroupMutationRequestVolume` | 26 | 165,084 | 213,230 | 18,373 | 0 | 2,187 | 129 | 4,942 |
| `OrganizationBootstrapRequestVolume` | 19 | 485,640 | 38,561 | 5,266 | 0 | 1,664 | 66 | 3,138 |
| `PaneReconnectRequestVolume` | 11 | 5,009 | 51,064 | 1,482 | 0 | 2,408 | 83 | 7,404 |
| `PaneRestartRequestVolume` | 34 | 13,765 | 41,813 | 1,909 | 0 | 6,212 | 277 | 20,144 |

## Latest Multi-Party Scenarios (`bob-and-alice`)

| Scenario | Reqs | 409s | Req B | Res B | API Stmts | Pure Repeats | Client SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `attachmentAccess` | 252 | 2 | 1,485,913 | 2,851,050 | 6,125 | 293 | 12,037 |
| `billingPurgeRecovery` | 371 | 11 | 4,360,201 | 3,582,626 | 10,617 | 515 | 23,154 |
| `concurrentFirstWriters` | 206 | 3 | 1,181,830 | 3,207,538 | 4,894 | 194 | 12,305 |
| `deviceFirstCatchUp` | 228 | 2 | 2,172,523 | 1,696,953 | 6,996 | 313 | 16,262 |
| `documentPurge` | 344 | 8 | 2,576,458 | 4,079,733 | 9,165 | 437 | 21,263 |
| `firstMemberAdd` | 39 | 0 | 759,629 | 327,426 | 1,900 | 113 | 2,888 |
| `groupShrinkCarry` | 853 | 19 | 4,210,901 | 15,284,333 | 23,698 | 1,478 | 58,904 |
| `multiLinkDocument` | 233 | 6 | 1,375,466 | 3,473,652 | 6,502 | 374 | 15,593 |
| `nestedTree` | 410 | 13 | 2,014,356 | 7,559,198 | 11,118 | 690 | 26,523 |
| `realtimeHints` | 170 | 3 | 1,607,055 | 1,068,044 | 5,108 | 259 | 9,965 |
| `rotationHistory` | 392 | 11 | 1,744,856 | 7,048,385 | 9,710 | 540 | 23,480 |
| `stagedBaseline` | 90 | 3 | 37,029,397 | 73,594,195 | 2,691 | 123 | 5,582 |

## Latest Reload Scaling

| Docs | Folders | Reload | Reqs | Settled ms | API Stmts | Client SQL | Response B | PG B |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | first | 3 | 298 | 39 | 378 | 10,105 | 266,228 |
| 10 | 1 | settled | 2 | 173 | 31 | 86 | 4,674 | 196,519 |
| 13 | 1 | peer-edited | 10 | 521 | 230 | 749 | 69,941 | 952,717 |
| 100 | 10 | first | 3 | 529 | 65 | 2,478 | 71,295 | 527,514 |
| 100 | 10 | settled | 2 | 225.5 | 49 | 105 | 23,896 | 340,570 |
| 103 | 10 | peer-edited | 10 | 551 | 248 | 813 | 89,180 | 1,096,767 |

## Latest Realtime Hub Scaling

| Folders | Pass | Median ms | CPU ms | PG Stmts | Rows | PG Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | declaration | 19.7 | 7.8 | 10 | 17 | 75,859 |
| 100 | revalidation | 19.5 | 9.8 | 10 | 17 | 75,859 |

## Latest Rotation & Revocation Scaling

| Phase | Rotations | Depth | Reqs | 409s | PG Stmts | PG B | Local SQL | Wall ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `group-share` | 1 | 3 | 8 | 0 | 330 | 1,560,401 | 563 | 1,214 |
| `group-share` | 4 | 3 | 8 | 0 | 330 | 1,559,965 | 563 | 1,107 |
| `group-shrink` | 1 | 3 | 9 | 1 | 562 | 3,099,370 | 902 | 1,680 |
| `group-shrink` | 4 | 3 | 9 | 1 | 563 | 3,470,644 | 900 | 1,757 |
| `stale-writer-repair` | 1 | 3 | 12 | 2 | 324 | 2,195,093 | 480 | 820 |
| `stale-writer-repair` | 4 | 3 | 12 | 2 | 346 | 3,237,967 | 486 | 931 |
| `direct-revoke` | 1 | 3 | 9 | 1 | 348 | 2,391,162 | 556 | 975 |
| `direct-revoke` | 4 | 3 | 9 | 1 | 350 | 2,617,435 | 563 | 1,053 |
| `grantee-subtree-repair` | 1 | 3 | 7 | 1 | 238 | 1,809,201 | 461 | 814 |
| `grantee-subtree-repair` | 4 | 3 | 7 | 1 | 248 | 2,506,130 | 478 | 1,015 |
| `subtree-move` | 1 | 3 | 5 | 0 | 162 | 1,177,734 | 299 | 530 |
| `subtree-move` | 4 | 3 | 5 | 0 | 162 | 1,478,739 | 299 | 631 |
| `fresh-reader-hydration` | 1 | 3 | 29 | 0 | 760 | 5,400,677 | 2,637 | 2,172 |
| `fresh-reader-hydration` | 4 | 3 | 31 | 0 | 821 | 6,621,295 | 2,655 | 2,531 |
| `roster-vouched-share` | 1 | 3 | 9 | 0 | 184 | 788,850 | 325 | 400 |
| `roster-vouched-share` | 4 | 3 | 10 | 0 | 213 | 885,847 | 325 | 460 |

## Latest Rotation Baseline Scaling

| Phase | MiB | Race | Mode | Reqs | PG Stmts | Local SQL | Peak RSS MiB |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| `seed-history` | 1 | no | — | 4 | 87 | 219 | 141.3 |
| `seed-history` | 5 | no | — | 4 | 87 | 219 | 259.6 |
| `first-unlink-rotate` | 1 | no | inline | 3 | 87 | 338 | 37.3 |
| `first-unlink-rotate` | 5 | no | inline | 3 | 88 | 338 | 280.7 |
| `fresh-reader-sync` | 1 | no | — | 15 | 320 | 1,278 | 166.7 |
| `fresh-reader-sync` | 5 | no | — | 14 | 296 | 1,278 | 132.8 |
| `second-unlink-rotate` | 1 | no | inline | 3 | 88 | 419 | 10.7 |
| `second-unlink-rotate` | 5 | no | inline | 3 | 89 | 419 | 3.8 |

## Latest Cold Hydration Scaling

| Folders | Docs | Latency ms | Reqs | Serial | Total ms | List ms | Metadata ms | Resp B | PG Stmts | PG B | Local SQL |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 54 | 0 | 300 | 20 | 15 | 8,063.5 | 6,618.5 | 751 | 2,052,319 | 946.5 | 7,230,863 | 6,673 |
