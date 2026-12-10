import {
  type BrowserId,
  type CrossBrowserBenchmarkReport,
  computeSpeedup,
  type LatencyStats,
} from "./benchmarkEngineWorkerReport";

export function formatMs(ms: number | null): string {
  if (ms === null) return "N/A";
  if (ms >= 100) return `${ms.toFixed(1)} ms`;
  if (ms >= 10) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(3)} ms`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "N/A";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function formatBytesExact(bytes: number): string {
  return `${formatBytes(bytes)} (${bytes.toLocaleString("en-US")} B)`;
}

export function formatSpeedup(baselineMs: number, candidateMs: number): string {
  return `${computeSpeedup(baselineMs, candidateMs).toFixed(2)}x`;
}

function browserDisplayName(browser: BrowserId): string {
  if (browser === "chromium") return "Chromium";
  if (browser === "firefox") return "Firefox";
  return "WebKit (Safari)";
}

function formatLatencyPair(stats: LatencyStats): string {
  return `${formatMs(stats.medianMs)} (p95 ${formatMs(stats.p95Ms)})`;
}

function renderEnvironmentSection(
  report: CrossBrowserBenchmarkReport,
): string[] {
  return [
    "# Cross-Browser Engine Worker Benchmark",
    "",
    "Head-to-head browser OPFS-SAHPool (`chacha20`) benchmark comparing:",
    "",
    "- **Candidate A (`/engine-worker.js`):** Co-located Rust engine Dedicated",
    "  Worker (`tearleads_engine_wasm.wasm` + `sqlite3.wasm` OPFS-SAHPool +",
    "  synchronous OPFS blob pack, coarse JSON RPC).",
    "- **Candidate B (`packages/sqlite-worker`):** Legacy SQLite Dedicated Worker",
    "  (`/worker.js` + `sqlite3.wasm` OPFS-SAHPool, per-statement SQL `postMessage`",
    "  and main-thread `@tearleads/loro`).",
    "",
    "## Environment & Configuration",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Recorded at | \`${report.recordedAt}\` |`,
    `| Revision | \`${report.revision}\` |`,
    `| Platform | \`${report.environment.platform}/${report.environment.arch}\` |`,
    `| CPU | ${report.environment.cpu ?? "unknown"} |`,
    `| Bun | \`${report.environment.bunVersion}\` |`,
    `| Cold-init runs / browser / candidate | ${report.config.coldRuns} fresh contexts |`,
    `| Warm queries / op kind | ${report.config.queryOps} ops in batches of 20 (${report.config.warmupOps} warmup, ${report.config.seedDocuments} seeded notes) |`,
    `| Warm write transactions | ${report.config.txOps} multi-statement document saves (${report.config.warmupOps} warmup) |`,
    ...report.browsers.map(
      (b) =>
        `| ${browserDisplayName(b.browser)} | \`${b.browserVersion}\` (\`${b.persistence}\`) |`,
    ),
    "",
  ];
}

function renderLatencySections(report: CrossBrowserBenchmarkReport): string[] {
  const engineTableCount = report.browsers[0]?.engineWorker.coldInit.tableCount;
  const sqliteTableCount = report.browsers[0]?.sqliteWorker.coldInit.tableCount;
  const engineSchemaLabel =
    engineTableCount && engineTableCount > 0
      ? `${engineTableCount}-table`
      : "full";
  const sqliteSchemaLabel =
    sqliteTableCount && sqliteTableCount > 0
      ? `${sqliteTableCount}-table`
      : "subset";
  return [
    "## 1. Cold-Init Latency (Fresh Profile -> Open + Migrate)",
    "",
    "Speedup is `sqlite-worker / engine-worker` (> `1.00x` means",
    "`/engine-worker.js` is faster). Legacy `sqlite-worker` cold-init measures",
    `worker + \`sqlite3.wasm\` + \`ensureSqlTables\` (${sqliteSchemaLabel} client`,
    "subset; main-thread `loro-crdt` and `tearleads_wasm_bg.wasm` init are",
    "excluded), while `/engine-worker.js` times the coordinator's automatic",
    "`open` (both `sqlite3.wasm` and `tearleads_engine_wasm.wasm`",
    "compilation/instantiation plus OPFS SAHPool + blob pack open) and initial",
    `${engineSchemaLabel} Rust \`migrateSchema\` replies directly.`,
    "",
    "| Browser | Candidate | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.browsers.flatMap((b) => [
      `| ${browserDisplayName(b.browser)} | \`/engine-worker.js\` | ${formatLatencyPair(b.engineWorker.coldInit.open)} | ${formatLatencyPair(b.engineWorker.coldInit.migrate)} | ${formatLatencyPair(b.engineWorker.coldInit.total)} | ${formatMs(b.engineWorker.coldInit.total.minMs)}..${formatMs(b.engineWorker.coldInit.total.maxMs)} | ${b.engineWorker.coldInit.tableCount} |`,
      `| ${browserDisplayName(b.browser)} | \`packages/sqlite-worker\` | ${formatLatencyPair(b.sqliteWorker.coldInit.open)} | ${formatLatencyPair(b.sqliteWorker.coldInit.migrate)} | ${formatLatencyPair(b.sqliteWorker.coldInit.total)} | ${formatMs(b.sqliteWorker.coldInit.total.minMs)}..${formatMs(b.sqliteWorker.coldInit.total.maxMs)} | ${b.sqliteWorker.coldInit.tableCount} |`,
    ]),
    "",
    "## 2. Per-Query Latency (Warm Reads & Document Hydration)",
    "",
    "Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox",
    "and WebKit's 1 ms `performance.now()` coarsening).",
    "",
    "| Browser | Workload | `/engine-worker.js` median (p95) | `sqlite-worker` median (p95) | Speedup (`sqlite / engine`) |",
    "| --- | --- | ---: | ---: | ---: |",
    ...report.browsers.flatMap((b) => [
      `| ${browserDisplayName(b.browser)} | Single-row PK lookup (\`getContainer\`) | ${formatLatencyPair(b.engineWorker.queries.indexedLookup)} | ${formatLatencyPair(b.sqliteWorker.queries.indexedLookup)} | ${formatSpeedup(b.sqliteWorker.queries.indexedLookup.medianMs, b.engineWorker.queries.indexedLookup.medianMs)} |`,
      `| ${browserDisplayName(b.browser)} | Indexed list ${report.config.seedDocuments} rows (\`listDocuments\`) | ${formatLatencyPair(b.engineWorker.queries.listDocuments)} | ${formatLatencyPair(b.sqliteWorker.queries.listDocuments)} | ${formatSpeedup(b.sqliteWorker.queries.listDocuments.medianMs, b.engineWorker.queries.listDocuments.medianMs)} |`,
      `| ${browserDisplayName(b.browser)} | Hybrid FTS5 search (\`searchDocuments\`) | ${formatLatencyPair(b.engineWorker.queries.searchDocuments)} | ${formatLatencyPair(b.sqliteWorker.queries.searchDocuments)} | ${formatSpeedup(b.sqliteWorker.queries.searchDocuments.medianMs, b.engineWorker.queries.searchDocuments.medianMs)} |`,
      `| ${browserDisplayName(b.browser)} | Multi-query + CRDT read (\`readDocument\`) | ${formatLatencyPair(b.engineWorker.queries.readDocument)} | ${formatLatencyPair(b.sqliteWorker.queries.readDocument)} | ${formatSpeedup(b.sqliteWorker.queries.readDocument.medianMs, b.engineWorker.queries.readDocument.medianMs)} |`,
    ]),
    "",
    "## 3. Per-Transaction Latency (Multi-Statement Document Saves)",
    "",
    "Each sample times one multi-statement write transaction individually",
    "(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,",
    "so single-digit millisecond medians carry up to ±1 ms quantization error.",
    "",
    "| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max | `sqlite-worker` median (p95) | `sqlite-worker` min..max | Speedup (`sqlite / engine`) |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.browsers.map(
      (b) =>
        `| ${browserDisplayName(b.browser)} | ${formatLatencyPair(b.engineWorker.transactions.saveDocumentTx)} | ${formatMs(b.engineWorker.transactions.saveDocumentTx.minMs)}..${formatMs(b.engineWorker.transactions.saveDocumentTx.maxMs)} | ${formatLatencyPair(b.sqliteWorker.transactions.saveDocumentTx)} | ${formatMs(b.sqliteWorker.transactions.saveDocumentTx.minMs)}..${formatMs(b.sqliteWorker.transactions.saveDocumentTx.maxMs)} | ${formatSpeedup(b.sqliteWorker.transactions.saveDocumentTx.medianMs, b.engineWorker.transactions.saveDocumentTx.medianMs)} |`,
    ),
    "",
  ];
}

function renderMemoryAndSizeSections(
  report: CrossBrowserBenchmarkReport,
): string[] {
  return [
    "## 4. Memory Footprint (Post-Workload Snapshot)",
    "",
    "Worker WASM linear memory is measured across all three browsers via a separate",
    "non-timed probe worker that observes live `WebAssembly.Memory` instances (`2`",
    "instances for `/engine-worker.js`: `sqlite3.wasm` +",
    "`tearleads_engine_wasm.wasm`; `1` instance for `packages/sqlite-worker`:",
    "`sqlite3.wasm`). Main-thread `loro_wasm_bg.wasm` linear memory (used only by",
    "the legacy `packages/sqlite-worker` path) is excluded from both Worker WASM",
    "and Page JS Heap columns, so the legacy stack's total WASM footprint is",
    "higher than the worker-only figure shown here. JS heap figures are reported",
    "from Chromium `performance.memory` and CDP (`Performance.getMetrics` on",
    "pages, `Runtime.getHeapUsage` on dedicated workers; `N/A` on Firefox and",
    "WebKit where those APIs are unavailable).",
    "",
    "| Browser | Candidate | Worker WASM Linear Memory (instances) | Worker JS Heap Used | Page JS Heap Used | CDP Page JS Heap | CDP Worker JS Heap |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.browsers.flatMap((b) => [
      `| ${browserDisplayName(b.browser)} | \`/engine-worker.js\` | ${formatBytes(b.engineWorker.memory.workerWasmLinearMemoryBytes)} (${b.engineWorker.memory.workerWasmMemoryCount ?? "N/A"}) | ${formatBytes(b.engineWorker.memory.workerJsHeapUsedBytes)} | ${formatBytes(b.engineWorker.memory.pageJsHeapUsedBytes)} | ${formatBytes(b.engineWorker.memory.cdpPageJsHeapUsedBytes)} | ${formatBytes(b.engineWorker.memory.cdpWorkerJsHeapUsedBytes)} |`,
      `| ${browserDisplayName(b.browser)} | \`packages/sqlite-worker\` | ${formatBytes(b.sqliteWorker.memory.workerWasmLinearMemoryBytes)} (${b.sqliteWorker.memory.workerWasmMemoryCount ?? "N/A"}) | ${formatBytes(b.sqliteWorker.memory.workerJsHeapUsedBytes)} | ${formatBytes(b.sqliteWorker.memory.pageJsHeapUsedBytes)} | ${formatBytes(b.sqliteWorker.memory.cdpPageJsHeapUsedBytes)} | ${formatBytes(b.sqliteWorker.memory.cdpWorkerJsHeapUsedBytes)} |`,
    ]),
    "",
    "## 5. Bundle & WASM Raw + Gzip Sizes",
    "",
    "| Artifact | Raw Size | Gzip Size |",
    "| --- | ---: | ---: |",
    ...report.bundleSizes.assets.map(
      (asset) =>
        `| \`${asset.label}\` | ${formatBytesExact(asset.rawBytes)} | ${formatBytesExact(asset.gzipBytes)} |`,
    ),
    "",
    "### Combined Totals",
    "",
    "| Stack | Raw Total | Gzip Total |",
    "| --- | ---: | ---: |",
    `| Candidate A: \`engine-worker.js\` + \`sqlite3.wasm\` + \`tearleads_engine_wasm.wasm\` | ${formatBytesExact(report.bundleSizes.totals.engineWorkerBundle.rawBytes)} | ${formatBytesExact(report.bundleSizes.totals.engineWorkerBundle.gzipBytes)} |`,
    `| Candidate B (worker only): \`worker.js\` + \`sqlite3.wasm\` | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerOnly.rawBytes)} | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerOnly.gzipBytes)} |`,
    ...(report.bundleSizes.totals.sqliteWorkerPlusCoreWasm
      ? [
          `| Candidate B + legacy core WASM (\`tearleads_wasm_bg.wasm\`) | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerPlusCoreWasm.rawBytes)} | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerPlusCoreWasm.gzipBytes)} |`,
        ]
      : []),
    ...(report.bundleSizes.totals.sqliteWorkerPlusCoreAndLoroWasm
      ? [
          `| Candidate B + legacy core WASM + main-thread \`loro_wasm_bg.wasm\` | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerPlusCoreAndLoroWasm.rawBytes)} | ${formatBytesExact(report.bundleSizes.totals.sqliteWorkerPlusCoreAndLoroWasm.gzipBytes)} |`,
        ]
      : []),
    "",
  ];
}

export function renderMarkdownReport(
  report: CrossBrowserBenchmarkReport,
): string {
  return [
    ...renderEnvironmentSection(report),
    ...renderLatencySections(report),
    ...renderMemoryAndSizeSections(report),
  ].join("\n");
}
