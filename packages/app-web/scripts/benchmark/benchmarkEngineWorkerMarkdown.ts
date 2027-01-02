import {
  type BrowserId,
  type CandidateBrowserReport,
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

function formatRange(stats: LatencyStats): string {
  return `${formatMs(stats.minMs)}..${formatMs(stats.maxMs)}`;
}

/** The engine worker's figures as one table row for each browser. */
function browserRows(
  report: CrossBrowserBenchmarkReport,
  cells: (engineWorker: CandidateBrowserReport) => readonly (string | number)[],
): string[] {
  return report.browsers.map(
    ({ browser, engineWorker }) =>
      `| ${[browserDisplayName(browser), ...cells(engineWorker)].join(" | ")} |`,
  );
}

function renderEnvironmentSection(
  report: CrossBrowserBenchmarkReport,
): string[] {
  return [
    "# Cross-Browser Engine Worker Benchmark",
    "",
    "Browser OPFS-SAHPool (`chacha20`) benchmark for the co-located Rust engine",
    "Dedicated Worker (`/engine-worker.js`: `tearleads_engine_wasm.wasm` +",
    "`sqlite3.wasm` OPFS-SAHPool + synchronous OPFS blob pack, binary Protobuf frames).",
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
    ...(report.environment.loadAverage1m === undefined
      ? []
      : [
          `| Load average (1 min) | ${report.environment.loadAverage1m.toFixed(2)} |`,
        ]),
    `| Cold-init runs / browser | ${report.config.coldRuns} fresh contexts |`,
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
  const engineSchemaLabel =
    engineTableCount && engineTableCount > 0
      ? `${engineTableCount}-table`
      : "full";
  return [
    "## 1. Cold-Init Latency (Fresh Profile -> Open + Migrate)",
    "",
    "`/engine-worker.js` times the coordinator's automatic `open` (both",
    "`sqlite3.wasm` and `tearleads_engine_wasm.wasm` compilation/instantiation",
    `plus OPFS SAHPool + blob pack open) and initial ${engineSchemaLabel} Rust`,
    "`migrateSchema` replies directly.",
    "",
    "| Browser | Open median (p95) | Migrate median (p95) | Total median (p95) | Total min..max | Tables |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...browserRows(report, ({ coldInit }) => [
      formatLatencyPair(coldInit.open),
      formatLatencyPair(coldInit.migrate),
      formatLatencyPair(coldInit.total),
      formatRange(coldInit.total),
      coldInit.tableCount,
    ]),
    "",
    "## 2. Per-Query Latency (Warm Reads & Document Hydration)",
    "",
    "Each sample averages a 20-op micro-batch (0.05 ms resolution under Firefox",
    "and WebKit's 1 ms `performance.now()` coarsening).",
    "",
    "| Browser | Workload | `/engine-worker.js` median (p95) |",
    "| --- | --- | ---: |",
    ...report.browsers.flatMap((b) => [
      `| ${browserDisplayName(b.browser)} | Single-row PK lookup (\`getContainer\`) | ${formatLatencyPair(b.engineWorker.queries.indexedLookup)} |`,
      `| ${browserDisplayName(b.browser)} | Indexed list ${report.config.seedDocuments} rows (\`listDocuments\`) | ${formatLatencyPair(b.engineWorker.queries.listDocuments)} |`,
      `| ${browserDisplayName(b.browser)} | Hybrid FTS5 search (\`searchDocuments\`) | ${formatLatencyPair(b.engineWorker.queries.searchDocuments)} |`,
      `| ${browserDisplayName(b.browser)} | Multi-query + CRDT read (\`readDocument\`) | ${formatLatencyPair(b.engineWorker.queries.readDocument)} |`,
    ]),
    "",
    "## 3. Per-Transaction Latency (Multi-Statement Document Saves)",
    "",
    "Each sample times one multi-statement write transaction individually",
    "(`measureOps`); Firefox and WebKit quantize `performance.now()` to 1 ms,",
    "so single-digit millisecond medians carry up to ±1 ms quantization error.",
    "",
    "| Browser | `/engine-worker.js` median (p95) | `/engine-worker.js` min..max |",
    "| --- | ---: | ---: |",
    ...browserRows(report, ({ transactions }) => [
      formatLatencyPair(transactions.saveDocumentTx),
      formatRange(transactions.saveDocumentTx),
    ]),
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
    "`tearleads_engine_wasm.wasm`). JS heap figures are reported from Chromium",
    "`performance.memory` and CDP (`Performance.getMetrics` on pages,",
    "`Runtime.getHeapUsage` on dedicated workers; `N/A` on Firefox and WebKit",
    "where those APIs are unavailable).",
    "",
    "| Browser | Worker WASM Linear Memory (instances) | Worker JS Heap Used | Page JS Heap Used | CDP Page JS Heap | CDP Worker JS Heap |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...browserRows(report, ({ memory }) => [
      `${formatBytes(memory.workerWasmLinearMemoryBytes)} (${memory.workerWasmMemoryCount ?? "N/A"})`,
      formatBytes(memory.workerJsHeapUsedBytes),
      formatBytes(memory.pageJsHeapUsedBytes),
      formatBytes(memory.cdpPageJsHeapUsedBytes),
      formatBytes(memory.cdpWorkerJsHeapUsedBytes),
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
    `| \`engine-worker.js\` + \`sqlite3.wasm\` + \`tearleads_engine_wasm.wasm\` | ${formatBytesExact(report.bundleSizes.totals.engineWorkerBundle.rawBytes)} | ${formatBytesExact(report.bundleSizes.totals.engineWorkerBundle.gzipBytes)} |`,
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
