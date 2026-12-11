import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

export type BrowserId = "chromium" | "firefox" | "webkit";
export type CandidateId = "engine-worker" | "sqlite-worker";

export const ALL_BROWSERS: readonly BrowserId[] = [
  "chromium",
  "firefox",
  "webkit",
];

export interface LatencyStats {
  readonly count: number;
  readonly minMs: number;
  readonly medianMs: number;
  readonly meanMs: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface ColdInitSample {
  readonly openMs: number;
  readonly migrateMs: number;
  readonly totalMs: number;
  readonly tableCount: number;
}

export interface ColdInitSummary {
  readonly open: LatencyStats;
  readonly migrate: LatencyStats;
  readonly total: LatencyStats;
  readonly tableCount: number;
}

export interface MemoryFootprint {
  readonly workerWasmLinearMemoryBytes: number | null;
  readonly workerWasmMemoryCount: number | null;
  readonly workerJsHeapUsedBytes: number | null;
  readonly workerJsHeapTotalBytes: number | null;
  readonly pageJsHeapUsedBytes: number | null;
  readonly pageJsHeapTotalBytes: number | null;
  readonly cdpPageJsHeapUsedBytes: number | null;
  readonly cdpPageJsHeapTotalBytes: number | null;
  readonly cdpWorkerJsHeapUsedBytes: number | null;
  readonly cdpWorkerJsHeapTotalBytes: number | null;
}

export interface CandidateBrowserReport {
  readonly candidate: CandidateId;
  readonly coldInit: ColdInitSummary;
  readonly queries: {
    readonly indexedLookup: LatencyStats;
    readonly listDocuments: LatencyStats;
    readonly readDocument: LatencyStats;
    readonly searchDocuments: LatencyStats;
  };
  readonly transactions: {
    readonly saveDocumentTx: LatencyStats;
  };
  readonly memory: MemoryFootprint;
}

export interface BrowserBenchmarkReport {
  readonly browser: BrowserId;
  readonly browserVersion: string;
  readonly persistence: "opfs-sahpool";
  readonly engineWorker: CandidateBrowserReport;
  readonly sqliteWorker: CandidateBrowserReport;
}

export interface AssetSizeEntry {
  readonly label: string;
  readonly path: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface BundleSizeSummary {
  readonly assets: readonly AssetSizeEntry[];
  readonly totals: {
    readonly engineWorkerBundle: {
      readonly rawBytes: number;
      readonly gzipBytes: number;
    };
    readonly sqliteWorkerOnly: {
      readonly rawBytes: number;
      readonly gzipBytes: number;
    };
    readonly sqliteWorkerPlusCoreWasm: {
      readonly rawBytes: number;
      readonly gzipBytes: number;
    } | null;
    readonly sqliteWorkerPlusCoreAndLoroWasm: {
      readonly rawBytes: number;
      readonly gzipBytes: number;
    } | null;
  };
}

export interface BenchmarkConfig {
  readonly browsers: readonly BrowserId[];
  readonly coldRuns: number;
  readonly queryOps: number;
  readonly txOps: number;
  readonly seedDocuments: number;
  readonly warmupOps: number;
}

export interface CrossBrowserBenchmarkReport {
  readonly schemaVersion: 1;
  readonly recordedAt: string;
  readonly revision: string;
  readonly environment: {
    readonly bunVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpu: string | null;
  };
  readonly config: BenchmarkConfig;
  readonly bundleSizes: BundleSizeSummary;
  readonly browsers: readonly BrowserBenchmarkReport[];
}

export interface BenchmarkCliOptions {
  readonly browsers: readonly BrowserId[];
  readonly coldRuns: number;
  readonly queryOps: number;
  readonly txOps: number;
  readonly seedDocuments: number;
  readonly warmupOps: number;
  readonly outJson: string | undefined;
  readonly outMd: string | undefined;
  readonly help: boolean;
}

export interface ArtifactSizePaths {
  readonly engineWorkerJs: string;
  readonly workerJs: string;
  readonly sqliteWasm: string;
  readonly engineWasm: string;
  readonly coreWasm?: string | undefined;
  readonly loroWasm?: string | undefined;
}

function roundMs(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function percentile(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 1) {
    return sorted[0] ?? 0;
  }
  const index = (p / 100) * (n - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  if (lo === hi) {
    return loVal;
  }
  return loVal + (hiVal - loVal) * (index - lo);
}

/** Computes min, median, mean, p95, and max (in ms) over a non-empty sample list. */
export function summarizeLatencies(samples: readonly number[]): LatencyStats {
  if (samples.length === 0) {
    throw new Error("Cannot summarize an empty latency sample array.");
  }
  for (const sample of samples) {
    if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0) {
      throw new Error(
        `Latency sample must be a non-negative finite number, got ${String(sample)}`,
      );
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    medianMs: roundMs(percentile(sorted, 50)),
    meanMs: roundMs(sum / sorted.length),
    p95Ms: roundMs(percentile(sorted, 95)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

export function summarizeColdInit(
  samples: readonly ColdInitSample[],
): ColdInitSummary {
  if (samples.length === 0) {
    throw new Error("Cannot summarize empty cold-init samples.");
  }
  const expectedTableCount = samples[0]?.tableCount ?? 0;
  for (const sample of samples) {
    if (sample.tableCount !== expectedTableCount) {
      throw new Error(
        `Inconsistent migrated table counts across cold-init runs: expected ${expectedTableCount}, got ${sample.tableCount}`,
      );
    }
  }
  return {
    open: summarizeLatencies(samples.map((s) => s.openMs)),
    migrate: summarizeLatencies(samples.map((s) => s.migrateMs)),
    total: summarizeLatencies(samples.map((s) => s.totalMs)),
    tableCount: expectedTableCount,
  };
}

/** Ratio `baselineMs / candidateMs` (> 1 means candidate is faster). */
export function computeSpeedup(
  baselineMs: number,
  candidateMs: number,
): number {
  if (
    !Number.isFinite(baselineMs) ||
    !Number.isFinite(candidateMs) ||
    baselineMs < 0 ||
    candidateMs < 0
  ) {
    throw new Error("Speedup inputs must be non-negative finite numbers.");
  }
  if (baselineMs === 0 && candidateMs === 0) {
    return 1;
  }
  const safeCandidate = Math.max(candidateMs, 0.001);
  return Math.max(0.01, Math.round((baselineMs / safeCandidate) * 100) / 100);
}

function formatAssetPath(filePath: string, baseDir?: string): string {
  const raw = baseDir ? relative(baseDir, filePath) : filePath;
  return sep === "\\" ? raw.replaceAll("\\", "/") : raw;
}

async function measureOneAsset(
  label: string,
  filePath: string,
  baseDir?: string,
): Promise<AssetSizeEntry> {
  const bytes = new Uint8Array(await readFile(filePath));
  const gzipBytes = Bun.gzipSync(bytes).byteLength;
  return {
    label,
    path: formatAssetPath(filePath, baseDir),
    rawBytes: bytes.byteLength,
    gzipBytes,
  };
}

function sumAssets(entries: readonly AssetSizeEntry[]): {
  readonly rawBytes: number;
  readonly gzipBytes: number;
} {
  return {
    rawBytes: entries.reduce((sum, entry) => sum + entry.rawBytes, 0),
    gzipBytes: entries.reduce((sum, entry) => sum + entry.gzipBytes, 0),
  };
}

export async function measureArtifactSizes(
  paths: ArtifactSizePaths,
  baseDir?: string,
): Promise<BundleSizeSummary> {
  const [engineWorkerJs, workerJs, sqliteWasm, engineWasm] = await Promise.all([
    measureOneAsset("engine-worker.js", paths.engineWorkerJs, baseDir),
    measureOneAsset("worker.js", paths.workerJs, baseDir),
    measureOneAsset("sqlite3.wasm", paths.sqliteWasm, baseDir),
    measureOneAsset("tearleads_engine_wasm.wasm", paths.engineWasm, baseDir),
  ]);
  const coreWasm = paths.coreWasm
    ? await measureOneAsset("tearleads_wasm_bg.wasm", paths.coreWasm, baseDir)
    : undefined;
  const loroWasm = paths.loroWasm
    ? await measureOneAsset("loro_wasm_bg.wasm", paths.loroWasm, baseDir)
    : undefined;
  const assets = [
    engineWorkerJs,
    engineWasm,
    workerJs,
    sqliteWasm,
    ...(coreWasm ? [coreWasm] : []),
    ...(loroWasm ? [loroWasm] : []),
  ];
  return {
    assets,
    totals: {
      engineWorkerBundle: sumAssets([engineWorkerJs, sqliteWasm, engineWasm]),
      sqliteWorkerOnly: sumAssets([workerJs, sqliteWasm]),
      sqliteWorkerPlusCoreWasm: coreWasm
        ? sumAssets([workerJs, sqliteWasm, coreWasm])
        : null,
      sqliteWorkerPlusCoreAndLoroWasm:
        coreWasm && loroWasm
          ? sumAssets([workerJs, sqliteWasm, coreWasm, loroWasm])
          : null,
    },
  };
}

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer, got '${raw}'`);
  }
  return parsed;
}

function parseBrowserList(raw: string): BrowserId[] {
  const parts = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("--browsers requires at least one browser name");
  }
  const out: BrowserId[] = [];
  for (const part of parts) {
    if (part !== "chromium" && part !== "firefox" && part !== "webkit") {
      throw new Error(
        `Unsupported browser '${part}' (expected chromium, firefox, or webkit)`,
      );
    }
    if (!out.includes(part)) {
      out.push(part);
    }
  }
  return out;
}

export function parseBenchmarkCliArgs(
  argv: readonly string[],
  baseDir: string = process.cwd(),
): BenchmarkCliOptions {
  let browsers: BrowserId[] = [...ALL_BROWSERS];
  let coldRuns = 5;
  let queryOps = 200;
  let txOps = 30;
  let seedDocuments = 20;
  let warmupOps = 5;
  let outJson: string | undefined;
  let outMd: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("-")) {
      throw new Error(`${arg} requires a value`);
    }
    i += 1;
    switch (arg) {
      case "--browsers":
        browsers = parseBrowserList(next);
        break;
      case "--cold-runs":
        coldRuns = parsePositiveInt(next, arg);
        break;
      case "--query-ops":
        queryOps = parsePositiveInt(next, arg);
        break;
      case "--tx-ops":
        txOps = parsePositiveInt(next, arg);
        break;
      case "--seed-docs":
        seedDocuments = parsePositiveInt(next, arg);
        break;
      case "--warmup-ops":
        warmupOps = parsePositiveInt(next, arg);
        break;
      case "--out-json":
        outJson = resolve(baseDir, next);
        break;
      case "--out-md":
        outMd = resolve(baseDir, next);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    browsers,
    coldRuns,
    queryOps,
    txOps,
    seedDocuments,
    warmupOps,
    outJson,
    outMd,
    help,
  };
}
