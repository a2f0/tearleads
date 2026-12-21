# Engine worker benchmarks

[`benchmarks.json`](benchmarks.json) is the append-only ledger of
cross-browser `/engine-worker.js` benchmarks that the metrics site's Rust / WASM
Core tab reads at build time. Each checkpoint stores one unmodified
`bun run perf:engine-worker` report (Chromium, Firefox, and WebKit cold open and
migrate, warm reads, write transactions, memory, and worker stack sizes) and,
from `001` on, per-crate size attribution for `tearleads_wasm_bg.wasm` and
`tearleads_engine_wasm.wasm`. Checkpoint `000-baseline` is
[`cross-browser-baseline.json`](cross-browser-baseline.json), which stays as
the original report with its [Markdown rendering](cross-browser-baseline.md).

## Ledger schema

```jsonc
{
  "schemaVersion": 1,
  "updatedAt": "<ISO time of the last append>",
  "checkpoints": [
    {
      "id": "001-wasm-shrink-passes", // NNN-slug, unique
      "label": "<what changed>",
      "pr": 4212, // optional
      "benchmark": { /* perf:engine-worker --out-json report, schemaVersion 1 */ },
      "wasmSize": { // optional
        "core": { "artifact": "tearleads_wasm_bg.wasm", "rawBytes": 0, "gzipBytes": 0,
                  "codeBytes": 0, "crates": [
                    { "crateGroup": "fips204", "functionCount": 0, "rawBytes": 0, "gzipBytes": 0 }
                  ] },
        "engine": { "artifact": "tearleads_engine_wasm.wasm", "...": "same shape" }
      }
    }
  ]
}
```

`benchmark.environment.loadAverage1m` records the host's 1-minute load average
when the run started. Artifact `rawBytes`/`gzipBytes` come from the stripped,
shipped-equivalent build; each crate's `rawBytes` is its code-section bytes and
`gzipBytes` the gzip of its function bodies compressed on their own, so crate
gzip sizes do not add up to the artifact's.

## Recording a checkpoint

From a clean, merged `main`, with the host otherwise idle:

```sh
bun run --filter='@tearleads/client-sdk' build
bun run perf:engine-worker -- --out-json .test_files/engine-worker.json
bun run perf:wasm-size -- --symbols --json > .test_files/wasm-core.json
bun run perf:wasm-size -- --engine --symbols --json > .test_files/wasm-engine.json
bun run perf:engine-worker:record -- --id <NNN-slug> --label '<what changed>' \
  --bench .test_files/engine-worker.json \
  --core-wasm .test_files/wasm-core.json --engine-wasm .test_files/wasm-engine.json \
  [--pr <number>] [--top <crates, default 12>]
```

The recorder refuses a duplicate or malformed id, a report without the fields
the site reads, and WASM size output without symbols, stripped sizes, or
per-crate gzip sizes. Ship
the updated ledger through `ship-pr`, then deploy the metrics site.
