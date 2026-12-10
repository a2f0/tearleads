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
| Recorded at | `2026-12-10T23:00:03.603Z` |
| Revision | `1c40ad900` |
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
worker + `sqlite3.wasm` + `ensureSqlTables` only (main-thread `loro-crdt` and
`tearleads_wasm_bg.wasm` init are excluded), while `/engine-worker.js` times
the coordinator's automatic `open` (both `sqlite3.wasm` and
`tearleads_engine_wasm.wasm` compilation/instantiation plus OPFS SAHPool +
blob pack open) and initial 74-table Rust `migrateSchema` replies directly.

| Browser | Candidate | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | `/engine-worker.js` | 97.40 ms (p95 136.9 ms) | 78.20 ms (p95 83.34 ms) | 181.4 ms (p95 215.6 ms) | 167.4 ms..223.4 ms | 74 |
| Chromium | `packages/sqlite-worker` | 89.40 ms (p95 94.60 ms) | 340.8 ms (p95 483.8 ms) | 425.3 ms (p95 578.3 ms) | 394.8 ms..614.3 ms | 56 |
| Firefox | `/engine-worker.js` | 222.0 ms (p95 305.6 ms) | 75.00 ms (p95 122.6 ms) | 340.0 ms (p95 366.6 ms) | 263.0 ms..368.0 ms | 74 |
| Firefox | `packages/sqlite-worker` | 162.0 ms (p95 246.0 ms) | 256.0 ms (p95 477.6 ms) | 401.0 ms (p95 723.6 ms) | 328.0 ms..746.0 ms | 56 |
| WebKit (Safari) | `/engine-worker.js` | 159.0 ms (p95 186.0 ms) | 52.00 ms (p95 54.40 ms) | 208.0 ms (p95 240.4 ms) | 206.0 ms..247.0 ms | 74 |
| WebKit (Safari) | `packages/sqlite-worker` | 113.0 ms (p95 141.8 ms) | 108.0 ms (p95 120.8 ms) | 221.0 ms (p95 262.6 ms) | 203.0 ms..272.0 ms | 56 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) | `sqlite-worker` median (p95) | Speedup (`sqlite / engine`) |
| --- | --- | ---: | ---: | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 0.393 ms (p95 0.411 ms) | 0.393 ms (p95 0.470 ms) | 1.00x |
| Chromium | Indexed list 20 rows (`listDocuments`) | 0.613 ms (p95 0.656 ms) | 0.442 ms (p95 0.520 ms) | 0.72x |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 1.303 ms (p95 1.369 ms) | 1.278 ms (p95 1.483 ms) | 0.98x |
| Chromium | Multi-query + CRDT read (`readDocument`) | 1.138 ms (p95 1.367 ms) | 1.108 ms (p95 1.408 ms) | 0.97x |
| Firefox | Single-row PK lookup (`getContainer`) | 0.375 ms (p95 0.655 ms) | 0.275 ms (p95 0.300 ms) | 0.73x |
| Firefox | Indexed list 20 rows (`listDocuments`) | 0.650 ms (p95 0.805 ms) | 0.450 ms (p95 0.727 ms) | 0.69x |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 1.300 ms (p95 1.605 ms) | 1.600 ms (p95 2.005 ms) | 1.23x |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.850 ms (p95 0.900 ms) | 1.125 ms (p95 1.355 ms) | 1.32x |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.200 ms (p95 0.310 ms) | 0.450 ms (p95 0.555 ms) | 2.25x |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.400 ms (p95 0.555 ms) | 0.550 ms (p95 0.650 ms) | 1.38x |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 0.700 ms (p95 0.942 ms) | 1.525 ms (p95 2.460 ms) | 2.18x |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.450 ms (p95 0.950 ms) | 1.375 ms (p95 1.965 ms) | 3.06x |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max | `sqlite-worker` median (p95) | `sqlite-worker` min..max | Speedup (`sqlite / engine`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 20.85 ms (p95 24.36 ms) | 16.80 ms..24.90 ms | 18.90 ms (p95 25.07 ms) | 14.20 ms..27.10 ms | 0.91x |
| Firefox | 10.00 ms (p95 13.00 ms) | 8.000 ms..15.00 ms | 10.50 ms (p95 15.00 ms) | 7.000 ms..18.00 ms | 1.05x |
| WebKit (Safari) | 4.000 ms (p95 5.000 ms) | 4.000 ms..6.000 ms | 9.000 ms (p95 11.55 ms) | 7.000 ms..13.00 ms | 2.25x |

## 4. Memory Footprint (Post-Workload Snapshot)

Worker WASM linear memory is measured across all three browsers via a separate
non-timed probe worker that observes live `WebAssembly.Memory` instances (`2`
instances for `/engine-worker.js`: `sqlite3.wasm` +
`tearleads_engine_wasm.wasm`; `1` instance for `packages/sqlite-worker`:
`sqlite3.wasm`). JS heap figures are reported from Chromium
`performance.memory` and CDP (`Performance.getMetrics` on pages,
`Runtime.getHeapUsage` on dedicated workers; `N/A` on Firefox and WebKit
where those APIs are unavailable).

| Browser | Candidate | Worker WASM Linear Memory (instances) | Worker JS Heap Used | Page JS Heap Used | CDP Page JS Heap | CDP Worker JS Heap |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | `/engine-worker.js` | 9.75 MiB (2) | N/A | 1.87 MiB | 2.57 MiB | 3.42 MiB |
| Chromium | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | 33.03 MiB | 12.46 MiB | 2.83 MiB |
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
