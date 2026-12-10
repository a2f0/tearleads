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
| Recorded at | `2026-12-10T22:45:04.517Z` |
| Revision | `1544fc89d` |
| Platform | `darwin/arm64` |
| CPU | Apple M2 Pro |
| Bun | `1.4.3` |
| Cold-init runs / browser / candidate | 5 fresh contexts |
| Warm queries / op kind | 100 ops in batches of 5 (5 warmup, 20 seeded notes) |
| Warm write transactions | 30 multi-statement document saves (5 warmup) |
| Chromium | `156.0.8078.4` (`opfs-sahpool`) |
| Firefox | `157.0` (`opfs-sahpool`) |
| WebKit (Safari) | `27.2` (`opfs-sahpool`) |

## 1. Cold-Init Latency (Fresh Profile -> Open + Migrate)

Speedup is `sqlite-worker / engine-worker` (> `1.00x` means
`/engine-worker.js` is faster). Legacy `sqlite-worker` cold-init measures
worker + `sqlite3.wasm` + `ensureSqlTables` only (main-thread `loro-crdt` and
`tearleads_wasm_bg.wasm` init are excluded), while `/engine-worker.js` includes
both `sqlite3.wasm` and `tearleads_engine_wasm.wasm` compilation/instantiation
plus full 74-table Rust schema migration.

| Browser | Candidate | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | `/engine-worker.js` | 159.2 ms (p95 165.9 ms) | 16.70 ms (p95 18.24 ms) | 175.3 ms (p95 183.9 ms) | 163.5 ms..185.5 ms | 74 |
| Chromium | `packages/sqlite-worker` | 77.70 ms (p95 86.14 ms) | 298.5 ms (p95 343.5 ms) | 380.4 ms (p95 428.4 ms) | 329.4 ms..440.4 ms | 56 |
| Firefox | `/engine-worker.js` | 177.0 ms (p95 207.8 ms) | 11.00 ms (p95 12.00 ms) | 187.0 ms (p95 219.6 ms) | 186.0 ms..224.0 ms | 74 |
| Firefox | `packages/sqlite-worker` | 104.0 ms (p95 156.2 ms) | 139.0 ms (p95 152.8 ms) | 253.0 ms (p95 295.0 ms) | 236.0 ms..304.0 ms | 56 |
| WebKit (Safari) | `/engine-worker.js` | 196.0 ms (p95 212.4 ms) | 10.00 ms (p95 11.00 ms) | 206.0 ms (p95 222.6 ms) | 205.0 ms..225.0 ms | 74 |
| WebKit (Safari) | `packages/sqlite-worker` | 98.00 ms (p95 101.8 ms) | 84.00 ms (p95 86.80 ms) | 183.0 ms (p95 184.8 ms) | 180.0 ms..185.0 ms | 56 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 5-op micro-batch so sub-millisecond reads stay
measurable under Firefox and WebKit's 1 ms `performance.now()` coarsening.

| Browser | Workload | `/engine-worker.js` median (p95) | `sqlite-worker` median (p95) | Speedup (`sqlite / engine`) |
| --- | --- | ---: | ---: | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 0.360 ms (p95 0.422 ms) | 0.340 ms (p95 0.380 ms) | 0.94x |
| Chromium | Indexed list 20 rows (`listDocuments`) | 0.610 ms (p95 0.661 ms) | 0.420 ms (p95 0.483 ms) | 0.69x |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 1.260 ms (p95 1.423 ms) | 1.190 ms (p95 1.321 ms) | 0.94x |
| Chromium | Multi-query + CRDT read (`readDocument`) | 1.110 ms (p95 1.332 ms) | 1.060 ms (p95 1.241 ms) | 0.95x |
| Firefox | Single-row PK lookup (`getContainer`) | 0.200 ms (p95 0.410 ms) | 0.200 ms (p95 0.400 ms) | 1.00x |
| Firefox | Indexed list 20 rows (`listDocuments`) | 0.600 ms (p95 0.800 ms) | 0.400 ms (p95 0.400 ms) | 0.67x |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 1.200 ms (p95 1.620 ms) | 1.200 ms (p95 1.400 ms) | 1.00x |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.600 ms (p95 0.810 ms) | 0.900 ms (p95 1.200 ms) | 1.50x |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.200 ms (p95 0.200 ms) | 0.200 ms (p95 0.200 ms) | 1.00x |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.400 ms (p95 0.610 ms) | 0.400 ms (p95 0.400 ms) | 1.00x |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 0.800 ms (p95 1.010 ms) | 1.000 ms (p95 1.210 ms) | 1.25x |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.400 ms (p95 0.860 ms) | 0.800 ms (p95 1.250 ms) | 2.00x |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max | `sqlite-worker` median (p95) | `sqlite-worker` min..max | Speedup (`sqlite / engine`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 17.90 ms (p95 19.16 ms) | 14.50 ms..20.60 ms | 15.50 ms (p95 17.56 ms) | 13.50 ms..20.30 ms | 0.87x |
| Firefox | 8.000 ms (p95 9.550 ms) | 6.000 ms..15.00 ms | 10.00 ms (p95 11.00 ms) | 7.000 ms..12.00 ms | 1.25x |
| WebKit (Safari) | 4.000 ms (p95 4.000 ms) | 3.000 ms..6.000 ms | 5.000 ms (p95 8.100 ms) | 4.000 ms..9.000 ms | 1.25x |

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
| Chromium | `/engine-worker.js` | 9.75 MiB (2) | N/A | 1.86 MiB | 1.87 MiB | 3.21 MiB |
| Chromium | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | 33.07 MiB | 12.51 MiB | 2.82 MiB |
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
