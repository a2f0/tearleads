# Cross-Browser Engine Worker Benchmark

Browser OPFS-SAHPool (`chacha20`) benchmark for the co-located Rust engine
Dedicated Worker (`/engine-worker.js`: `tearleads_engine_wasm.wasm` +
`sqlite3.wasm` OPFS-SAHPool + synchronous OPFS blob pack, coarse JSON RPC).

## Environment & Configuration

| Field | Value |
| --- | --- |
| Recorded at | `2026-12-18T16:06:53.328Z` |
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
| Chromium | 106.1 ms (p95 127.7 ms) | 68.20 ms (p95 68.82 ms) | 174.3 ms (p95 195.2 ms) | 172.7 ms..200.2 ms | 76 |
| Firefox | 172.0 ms (p95 177.6 ms) | 36.00 ms (p95 38.40 ms) | 205.0 ms (p95 213.4 ms) | 188.0 ms..214.0 ms | 76 |
| WebKit (Safari) | 237.0 ms (p95 250.6 ms) | 46.00 ms (p95 46.00 ms) | 283.0 ms (p95 295.0 ms) | 272.0 ms..298.0 ms | 76 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) |
| --- | --- | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 1.255 ms (p95 1.318 ms) |
| Chromium | Indexed list 20 rows (`listDocuments`) | 1.383 ms (p95 1.459 ms) |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 3.175 ms (p95 3.423 ms) |
| Chromium | Multi-query + CRDT read (`readDocument`) | 1.080 ms (p95 1.290 ms) |
| Firefox | Single-row PK lookup (`getContainer`) | 0.550 ms (p95 0.600 ms) |
| Firefox | Indexed list 20 rows (`listDocuments`) | 0.950 ms (p95 1.000 ms) |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 2.025 ms (p95 2.233 ms) |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.600 ms (p95 0.677 ms) |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.350 ms (p95 0.455 ms) |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.700 ms (p95 0.827 ms) |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 1.400 ms (p95 1.532 ms) |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.425 ms (p95 0.792 ms) |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

Each sample times one multi-statement write transaction individually
(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,
so single-digit millisecond medians carry up to ±1 ms quantization error.

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max |
| --- | ---: | ---: |
| Chromium | 18.60 ms (p95 19.62 ms) | 16.70 ms..20.00 ms |
| Firefox | 7.000 ms (p95 8.000 ms) | 6.000 ms..8.000 ms |
| WebKit (Safari) | 4.000 ms (p95 5.000 ms) | 3.000 ms..6.000 ms |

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
| Chromium | 9.88 MiB (2) | N/A | 2.01 MiB | 1.98 MiB | 8.24 MiB |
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
