# Cross-Browser Engine Worker Benchmark

Browser OPFS-SAHPool (`chacha20`) benchmark for the co-located Rust engine
Dedicated Worker (`/engine-worker.js`: `tearleads_engine_wasm.wasm` +
`sqlite3.wasm` OPFS-SAHPool + synchronous OPFS blob pack, binary Protobuf frames).

## Environment & Configuration

| Field | Value |
| --- | --- |
| Recorded at | `2026-12-19T08:13:23.368Z` |
| Revision | `dffaed15c` |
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
| Chromium | 95.70 ms (p95 113.9 ms) | 66.60 ms (p95 66.88 ms) | 162.0 ms (p95 180.8 ms) | 160.9 ms..184.9 ms | 76 |
| Firefox | 152.0 ms (p95 152.8 ms) | 33.00 ms (p95 33.80 ms) | 184.0 ms (p95 185.8 ms) | 176.0 ms..186.0 ms | 76 |
| WebKit (Safari) | 243.0 ms (p95 249.8 ms) | 41.00 ms (p95 42.00 ms) | 285.0 ms (p95 291.4 ms) | 283.0 ms..293.0 ms | 76 |

## 2. Per-Query Latency (Warm Reads & Document Hydration)

Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox
and WebKit's 1 ms `performance.now()` coarsening).

| Browser | Workload | `/engine-worker.js` median (p95) |
| --- | --- | ---: |
| Chromium | Single-row PK lookup (`getContainer`) | 0.075 ms (p95 0.088 ms) |
| Chromium | Indexed list 20 rows (`listDocuments`) | 0.217 ms (p95 0.256 ms) |
| Chromium | Hybrid FTS5 search (`searchDocuments`) | 0.803 ms (p95 0.890 ms) |
| Chromium | Multi-query + CRDT read (`readDocument`) | 0.155 ms (p95 0.333 ms) |
| Firefox | Single-row PK lookup (`getContainer`) | 0.150 ms (p95 0.177 ms) |
| Firefox | Indexed list 20 rows (`listDocuments`) | 0.300 ms (p95 0.377 ms) |
| Firefox | Hybrid FTS5 search (`searchDocuments`) | 1.025 ms (p95 1.155 ms) |
| Firefox | Multi-query + CRDT read (`readDocument`) | 0.250 ms (p95 0.377 ms) |
| WebKit (Safari) | Single-row PK lookup (`getContainer`) | 0.150 ms (p95 0.150 ms) |
| WebKit (Safari) | Indexed list 20 rows (`listDocuments`) | 0.250 ms (p95 0.300 ms) |
| WebKit (Safari) | Hybrid FTS5 search (`searchDocuments`) | 0.800 ms (p95 1.028 ms) |
| WebKit (Safari) | Multi-query + CRDT read (`readDocument`) | 0.225 ms (p95 0.592 ms) |

## 3. Per-Transaction Latency (Multi-Statement Document Saves)

Each sample times one multi-statement write transaction individually
(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,
so single-digit millisecond medians carry up to ±1 ms quantization error.

| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max |
| --- | ---: | ---: |
| Chromium | 15.20 ms (p95 16.91 ms) | 13.30 ms..18.30 ms |
| Firefox | 5.000 ms (p95 6.000 ms) | 4.000 ms..7.000 ms |
| WebKit (Safari) | 3.000 ms (p95 4.000 ms) | 2.000 ms..4.000 ms |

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
| Chromium | 9.81 MiB (2) | N/A | 5.47 MiB | 4.89 MiB | 3.82 MiB |
| Firefox | 9.81 MiB (2) | N/A | N/A | N/A | N/A |
| WebKit (Safari) | 9.81 MiB (2) | N/A | N/A | N/A | N/A |

## 5. Bundle & WASM Raw + Gzip Sizes

| Artifact | Raw Size | Gzip Size |
| --- | ---: | ---: |
| `engine-worker.js` | 411.7 KiB (421,616 B) | 124.4 KiB (127,349 B) |
| `tearleads_engine_wasm.wasm` | 6.75 MiB (7,082,291 B) | 2.33 MiB (2,438,844 B) |
| `sqlite3.wasm` | 1.02 MiB (1,072,003 B) | 472.9 KiB (484,288 B) |

### Combined Totals

| Stack | Raw Total | Gzip Total |
| --- | ---: | ---: |
| `engine-worker.js` + `sqlite3.wasm` + `tearleads_engine_wasm.wasm` | 8.18 MiB (8,575,910 B) | 2.91 MiB (3,050,481 B) |
