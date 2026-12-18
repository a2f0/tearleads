# Cross-Browser Engine Worker Benchmark

Browser OPFS-SAHPool (`chacha20`) benchmark for the co-located Rust engine
Dedicated Worker (`/engine-worker.js`: `tearleads_engine_wasm.wasm` +
`sqlite3.wasm` OPFS-SAHPool + synchronous OPFS blob pack, coarse JSON RPC).

## Environment & Configuration

| Field | Value |
| --- | --- |
| Recorded at | `2026-12-18T12:37:03.208Z` |
| Revision | `9c5798cd5` |
| Platform | `darwin/arm64` |
| CPU | Apple M2 Pro |
| Bun | `1.4.3` |
| Cold-init runs / browser | 5 fresh contexts |
| Warm queries / op kind | 200 ops in batches of 20 (5 warmup, 20 seeded notes) |
| Warm write transactions | 30 multi-statement document saves (5 warmup) |
| Chromium | `156.0.8078.4` (`opfs-sahpool`) |
| Firefox | `157.0` (`opfs-sahpool`) |
| WebKit (Safari) | `27.2` (`opfs-sahpool`) |

## 1. Cold-Init Latency (Fresh Profile -> Open + Migrate)

`/engine-worker.js` times the coordinator's automatic `open` (both
`sqlite3.wasm` and `tearleads_engine_wasm.wasm` compilation/instantiation
plus OPFS SAHPool + blob pack open) and initial 76-table Rust
`migrateSchema` replies directly.

| Browser | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 112.2 ms (p95 147.7 ms) | 78.30 ms (p95 82.08 ms) | 188.3 ms (p95 229.7 ms) | 183.8 ms..239.1 ms | 76 |
| Firefox | 175.0 ms (p95 196.2 ms) | 38.00 ms (p95 41.20 ms) | 214.0 ms (p95 233.8 ms) | 212.0 ms..237.0 ms | 76 |
| WebKit (Safari) | 191.0 ms (p95 205.8 ms) | 54.00 ms (p95 55.80 ms) | 247.0 ms (p95 258.8 ms) | 245.0 ms..261.0 ms | 76 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) |
| --- | --- | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 1.225 ms (p95 1.288 ms) |
| Chromium | Indexed list 20 rows (`listDocuments`) | 1.408 ms (p95 1.542 ms) |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 3.263 ms (p95 3.564 ms) |
| Chromium | Multi-query + CRDT read (`readDocument`) | 1.140 ms (p95 1.526 ms) |
| Firefox | Single-row PK lookup (`getContainer`) | 0.500 ms (p95 0.600 ms) |
| Firefox | Indexed list 20 rows (`listDocuments`) | 1.075 ms (p95 1.178 ms) |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 2.275 ms (p95 2.428 ms) |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.600 ms (p95 0.810 ms) |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.375 ms (p95 0.477 ms) |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.725 ms (p95 0.800 ms) |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 1.475 ms (p95 1.655 ms) |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.450 ms (p95 0.910 ms) |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

Each sample times one multi-statement write transaction individually
(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,
so single-digit millisecond medians carry up to ±1 ms quantization error.

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max |
| --- | ---: | ---: |
| Chromium | 19.75 ms (p95 22.18 ms) | 17.70 ms..22.80 ms |
| Firefox | 8.000 ms (p95 12.00 ms) | 7.000 ms..14.00 ms |
| WebKit (Safari) | 4.000 ms (p95 5.000 ms) | 3.000 ms..5.000 ms |

## 4. Memory Footprint (Post-Workload Snapshot)

Worker WASM linear memory is measured across all three browsers via a separate
non-timed probe worker that observes live `WebAssembly.Memory` instances (`2`
instances for `/engine-worker.js`: `sqlite3.wasm` +
`tearleads_engine_wasm.wasm`). JS heap figures are reported from Chromium
`performance.memory` and CDP (`Performance.getMetrics` on pages,
`Runtime.getHeapUsage` on dedicated workers; `N/A` on Firefox and WebKit
where those APIs are unavailable).

| Browser | Worker WASM Linear Memory (instances) | Worker JS Heap Used | Page JS Heap Used | CDP Page JS Heap | CDP Worker JS Heap |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 9.88 MiB (2) | N/A | 2.01 MiB | 1.98 MiB | 8.22 MiB |
| Firefox | 9.88 MiB (2) | N/A | N/A | N/A | N/A |
| WebKit (Safari) | 9.88 MiB (2) | N/A | N/A | N/A | N/A |

## 5. Bundle & WASM Raw + Gzip Sizes

| Artifact | Raw Size | Gzip Size |
| --- | ---: | ---: |
| `engine-worker.js` | 690.8 KiB (707,351 B) | 194.4 KiB (199,059 B) |
| `tearleads_engine_wasm.wasm` | 6.76 MiB (7,084,994 B) | 2.38 MiB (2,492,020 B) |
| `sqlite3.wasm` | 1.02 MiB (1,072,003 B) | 472.9 KiB (484,288 B) |

### Combined Totals

| Stack | Raw Total | Gzip Total |
| --- | ---: | ---: |
| `engine-worker.js` + `sqlite3.wasm` + `tearleads_engine_wasm.wasm` | 8.45 MiB (8,864,348 B) | 3.03 MiB (3,175,367 B) |
