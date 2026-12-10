# Cross-Browser Engine Worker Benchmark

Head-to-head browser OPFS-SAHPool (`chacha20`) benchmark comparing:

- **Candidate A (`/engine-worker.js`):** Co-located Rust engine Dedicated
  Worker (`tearleads_engine_wasm.wasm` + `sqlite3.wasm` OPFS-SAHPool +
  synchronous OPFS blob pack, coarse JSON RPC).
- **Candidate B (`packages/sqlite-worker`):** Legacy SQLite Dedicated Worker
  (`/worker.js` + `sqlite3.wasm` OPFS-SAHPool, per-statement SQL `postMessage`
  and main-thread `@tearleads/loro`).

## Environment & Configuration

| Field | Value |
| --- | --- |
| Recorded at | `2026-12-10T23:15:05.790Z` |
| Revision | `42991aa71` |
| Platform | `darwin/arm64` |
| CPU | Apple M2 Pro |
| Bun | `1.4.3` |
| Cold-init runs / browser / candidate | 5 fresh contexts |
| Warm queries / op kind | 200 ops in batches of 20 (5 warmup, 20 seeded notes) |
| Warm write transactions | 30 multi-statement document saves (5 warmup) |
| Chromium | `156.0.8078.4` (`opfs-sahpool`) |
| Firefox | `157.0` (`opfs-sahpool`) |
| WebKit (Safari) | `27.2` (`opfs-sahpool`) |

## 1. Cold-Init Latency (Fresh Profile -> Open + Migrate)

Speedup is `sqlite-worker / engine-worker` (> `1.00x` means
`/engine-worker.js` is faster). Legacy `sqlite-worker` cold-init measures
worker + `sqlite3.wasm` + `ensureSqlTables` (56-table client
subset; main-thread `loro-crdt` and `tearleads_wasm_bg.wasm` init are
excluded), while `/engine-worker.js` times the coordinator's automatic
`open` (both `sqlite3.wasm` and `tearleads_engine_wasm.wasm`
compilation/instantiation plus OPFS SAHPool + blob pack open) and initial
74-table Rust `migrateSchema` replies directly.

| Browser | Candidate | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | `/engine-worker.js` | 86.30 ms (p95 132.0 ms) | 64.20 ms (p95 86.06 ms) | 149.2 ms (p95 218.0 ms) | 148.4 ms..234.3 ms | 74 |
| Chromium | `packages/sqlite-worker` | 75.40 ms (p95 83.54 ms) | 272.2 ms (p95 377.0 ms) | 346.6 ms (p95 460.6 ms) | 327.8 ms..486.2 ms | 56 |
| Firefox | `/engine-worker.js` | 266.0 ms (p95 336.6 ms) | 84.00 ms (p95 127.4 ms) | 371.0 ms (p95 442.8 ms) | 292.0 ms..448.0 ms | 74 |
| Firefox | `packages/sqlite-worker` | 204.0 ms (p95 243.0 ms) | 328.0 ms (p95 486.0 ms) | 501.0 ms (p95 699.0 ms) | 408.0 ms..729.0 ms | 56 |
| WebKit (Safari) | `/engine-worker.js` | 177.0 ms (p95 186.6 ms) | 55.00 ms (p95 66.20 ms) | 230.0 ms (p95 240.8 ms) | 215.0 ms..242.0 ms | 74 |
| WebKit (Safari) | `packages/sqlite-worker` | 112.0 ms (p95 201.4 ms) | 105.0 ms (p95 110.6 ms) | 214.0 ms (p95 311.0 ms) | 213.0 ms..334.0 ms | 56 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) | `sqlite-worker` median (p95) | Speedup (`sqlite / engine`) |
| --- | --- | ---: | ---: | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 0.297 ms (p95 0.330 ms) | 0.415 ms (p95 0.659 ms) | 1.40x |
| Chromium | Indexed list 20 rows (`listDocuments`) | 0.550 ms (p95 0.571 ms) | 0.408 ms (p95 0.521 ms) | 0.74x |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 1.125 ms (p95 1.277 ms) | 1.140 ms (p95 1.274 ms) | 1.01x |
| Chromium | Multi-query + CRDT read (`readDocument`) | 0.913 ms (p95 1.079 ms) | 0.990 ms (p95 1.310 ms) | 1.08x |
| Firefox | Single-row PK lookup (`getContainer`) | 0.400 ms (p95 0.700 ms) | 0.250 ms (p95 0.277 ms) | 0.63x |
| Firefox | Indexed list 20 rows (`listDocuments`) | 1.275 ms (p95 2.020 ms) | 0.400 ms (p95 0.725 ms) | 0.31x |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 2.175 ms (p95 3.032 ms) | 1.800 ms (p95 2.907 ms) | 0.83x |
| Firefox | Multi-query + CRDT read (`readDocument`) | 1.025 ms (p95 1.937 ms) | 1.350 ms (p95 1.678 ms) | 1.32x |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.200 ms (p95 0.227 ms) | 0.250 ms (p95 0.277 ms) | 1.25x |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.400 ms (p95 0.428 ms) | 0.425 ms (p95 0.528 ms) | 1.06x |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 0.750 ms (p95 0.982 ms) | 1.250 ms (p95 1.478 ms) | 1.67x |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.450 ms (p95 1.005 ms) | 0.975 ms (p95 1.360 ms) | 2.17x |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

Each sample times one multi-statement write transaction individually
(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,
so single-digit millisecond medians carry up to ±1 ms quantization error.

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max | `sqlite-worker` median (p95) | `sqlite-worker` min..max | Speedup (`sqlite / engine`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 15.95 ms (p95 17.36 ms) | 14.50 ms..19.00 ms | 15.70 ms (p95 20.29 ms) | 13.80 ms..21.10 ms | 0.98x |
| Firefox | 16.50 ms (p95 20.00 ms) | 9.000 ms..21.00 ms | 12.00 ms (p95 20.65 ms) | 8.000 ms..23.00 ms | 0.73x |
| WebKit (Safari) | 4.000 ms (p95 5.550 ms) | 3.000 ms..6.000 ms | 6.000 ms (p95 8.000 ms) | 5.000 ms..15.00 ms | 1.50x |

## 4. Memory Footprint (Post-Workload Snapshot)

Worker WASM linear memory is measured across all three browsers via a separate
non-timed probe worker that observes live `WebAssembly.Memory` instances (`2`
instances for `/engine-worker.js`: `sqlite3.wasm` +
`tearleads_engine_wasm.wasm`; `1` instance for `packages/sqlite-worker`:
`sqlite3.wasm`). Main-thread `loro_wasm_bg.wasm` linear memory (used only by
the legacy `packages/sqlite-worker` path) is excluded from both Worker WASM
and Page JS Heap columns, so the legacy stack's total WASM footprint is
higher than the worker-only figure shown here. JS heap figures are reported
from Chromium `performance.memory` and CDP (`Performance.getMetrics` on
pages, `Runtime.getHeapUsage` on dedicated workers; `N/A` on Firefox and
WebKit where those APIs are unavailable).

| Browser | Candidate | Worker WASM Linear Memory (instances) | Worker JS Heap Used | Page JS Heap Used | CDP Page JS Heap | CDP Worker JS Heap |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | `/engine-worker.js` | 9.75 MiB (2) | N/A | 1.88 MiB | 2.57 MiB | 3.66 MiB |
| Chromium | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | 33.07 MiB | 12.51 MiB | 2.83 MiB |
| Firefox | `/engine-worker.js` | 9.75 MiB (2) | N/A | N/A | N/A | N/A |
| Firefox | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | N/A | N/A | N/A |
| WebKit (Safari) | `/engine-worker.js` | 9.75 MiB (2) | N/A | N/A | N/A | N/A |
| WebKit (Safari) | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | N/A | N/A | N/A |

## 5. Bundle & WASM Raw + Gzip Sizes

| Artifact | Raw Size | Gzip Size |
| --- | ---: | ---: |
| `engine-worker.js` | 310.2 KiB (317,692 B) | 92.2 KiB (94,375 B) |
| `tearleads_engine_wasm.wasm` | 3.47 MiB (3,640,466 B) | 1.26 MiB (1,316,339 B) |
| `worker.js` | 242.4 KiB (248,243 B) | 74.4 KiB (76,216 B) |
| `sqlite3.wasm` | 1.02 MiB (1,072,003 B) | 472.9 KiB (484,288 B) |
| `tearleads_wasm_bg.wasm` | 1.52 MiB (1,594,121 B) | 558.8 KiB (572,169 B) |
| `loro_wasm_bg.wasm` | 4.01 MiB (4,201,224 B) | 1.36 MiB (1,430,934 B) |

### Combined Totals

| Stack | Raw Total | Gzip Total |
| --- | ---: | ---: |
| Candidate A: `engine-worker.js` + `sqlite3.wasm` + `tearleads_engine_wasm.wasm` | 4.80 MiB (5,030,161 B) | 1.81 MiB (1,895,002 B) |
| Candidate B (worker only): `worker.js` + `sqlite3.wasm` | 1.26 MiB (1,320,246 B) | 547.4 KiB (560,504 B) |
| Candidate B + legacy core WASM (`tearleads_wasm_bg.wasm`) | 2.78 MiB (2,914,367 B) | 1.08 MiB (1,132,673 B) |
| Candidate B + legacy core WASM + main-thread `loro_wasm_bg.wasm` | 6.79 MiB (7,115,591 B) | 2.44 MiB (2,563,607 B) |
