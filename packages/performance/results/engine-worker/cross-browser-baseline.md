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
| Recorded at | `2026-12-10T23:08:53.702Z` |
| Revision | `0fcb57287` |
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
| Chromium | `/engine-worker.js` | 88.90 ms (p95 114.5 ms) | 69.40 ms (p95 73.58 ms) | 158.3 ms (p95 187.8 ms) | 154.6 ms..195.2 ms | 74 |
| Chromium | `packages/sqlite-worker` | 76.90 ms (p95 78.34 ms) | 301.9 ms (p95 310.1 ms) | 379.2 ms (p95 388.2 ms) | 355.9 ms..389.3 ms | 54 |
| Firefox | `/engine-worker.js` | 158.0 ms (p95 177.0 ms) | 43.00 ms (p95 46.40 ms) | 198.0 ms (p95 220.2 ms) | 193.0 ms..224.0 ms | 74 |
| Firefox | `packages/sqlite-worker` | 115.0 ms (p95 119.2 ms) | 163.0 ms (p95 188.0 ms) | 278.0 ms (p95 306.6 ms) | 259.0 ms..312.0 ms | 54 |
| WebKit (Safari) | `/engine-worker.js` | 151.0 ms (p95 170.8 ms) | 47.00 ms (p95 51.20 ms) | 198.0 ms (p95 218.6 ms) | 194.0 ms..223.0 ms | 74 |
| WebKit (Safari) | `packages/sqlite-worker` | 102.0 ms (p95 103.8 ms) | 91.00 ms (p95 97.40 ms) | 193.0 ms (p95 199.4 ms) | 192.0 ms..201.0 ms | 54 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) | `sqlite-worker` median (p95) | Speedup (`sqlite / engine`) |
| --- | --- | ---: | ---: | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 0.290 ms (p95 0.313 ms) | 0.347 ms (p95 0.378 ms) | 1.20x |
| Chromium | Indexed list 20 rows (`listDocuments`) | 0.585 ms (p95 0.619 ms) | 0.350 ms (p95 0.441 ms) | 0.60x |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 1.197 ms (p95 1.402 ms) | 1.150 ms (p95 1.256 ms) | 0.96x |
| Chromium | Multi-query + CRDT read (`readDocument`) | 1.175 ms (p95 1.401 ms) | 0.933 ms (p95 1.170 ms) | 0.79x |
| Firefox | Single-row PK lookup (`getContainer`) | 0.250 ms (p95 0.300 ms) | 0.250 ms (p95 0.277 ms) | 1.00x |
| Firefox | Indexed list 20 rows (`listDocuments`) | 0.525 ms (p95 0.628 ms) | 0.400 ms (p95 0.428 ms) | 0.76x |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 1.125 ms (p95 1.337 ms) | 1.200 ms (p95 1.500 ms) | 1.07x |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.600 ms (p95 0.727 ms) | 0.800 ms (p95 0.927 ms) | 1.33x |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.150 ms (p95 0.227 ms) | 0.250 ms (p95 0.250 ms) | 1.67x |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.400 ms (p95 0.455 ms) | 0.350 ms (p95 0.428 ms) | 0.87x |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 0.700 ms (p95 0.932 ms) | 0.925 ms (p95 1.182 ms) | 1.32x |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.425 ms (p95 0.737 ms) | 0.825 ms (p95 1.082 ms) | 1.94x |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

Each sample times one multi-statement write transaction individually
(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,
so single-digit millisecond medians carry up to ±1 ms quantization error.

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max | `sqlite-worker` median (p95) | `sqlite-worker` min..max | Speedup (`sqlite / engine`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 18.05 ms (p95 21.00 ms) | 14.00 ms..21.60 ms | 15.30 ms (p95 18.13 ms) | 12.20 ms..20.20 ms | 0.85x |
| Firefox | 8.000 ms (p95 11.55 ms) | 6.000 ms..13.00 ms | 8.000 ms (p95 9.000 ms) | 7.000 ms..9.000 ms | 1.00x |
| WebKit (Safari) | 4.000 ms (p95 4.550 ms) | 3.000 ms..5.000 ms | 5.000 ms (p95 6.000 ms) | 5.000 ms..8.000 ms | 1.25x |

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
| Chromium | `/engine-worker.js` | 9.75 MiB (2) | N/A | 1.88 MiB | 1.88 MiB | 3.61 MiB |
| Chromium | `packages/sqlite-worker` | 8.00 MiB (1) | N/A | 33.08 MiB | 12.52 MiB | 2.86 MiB |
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
