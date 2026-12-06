import { readFile } from "node:fs/promises";

export const RUST_CORE_BENCHMARK_SCHEMA_VERSION = 1 as const;

export type ActiveCryptoBackend = "js" | "rust-wasm";

export interface RustCoreOperationBenchmark {
  readonly id: string;
  readonly slice: string;
  readonly label: string;
  readonly unit: "ms";
  readonly iterationsPerSample: number;
  readonly samples: number;
  readonly jsBaselineMs: number;
  readonly rustWasmMs: number;
  readonly activeCryptoMs: number;
  readonly speedup: number;
  readonly activeSpeedup: number;
  readonly activeBackend: ActiveCryptoBackend;
}

export interface RustCoreWasmSize {
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface RustCoreRuntimeInfo {
  readonly bun: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpu: string | null;
}

export interface RustCoreRunEntry {
  readonly id: string;
  readonly label: string;
  readonly recordedAt: string;
  readonly revision: string;
  readonly pr?: number;
  readonly runtime: RustCoreRuntimeInfo;
  readonly wasm: RustCoreWasmSize;
  readonly geoMeanSpeedup: number;
  readonly activeGeoMeanSpeedup: number;
  readonly totalJsMs: number;
  readonly totalRustWasmMs: number;
  readonly totalActiveMs: number;
  readonly operations: readonly RustCoreOperationBenchmark[];
}

export interface RustCoreBenchmarkLedger {
  readonly schemaVersion: typeof RUST_CORE_BENCHMARK_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly runs: readonly RustCoreRunEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  return value;
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string at ${path}.${key}`);
  }
  return value;
}

function requireNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Expected finite number at ${path}.${key}`);
  }
  return value;
}

function parseBackend(value: unknown, path: string): ActiveCryptoBackend {
  if (value === "js" || value === "rust-wasm") {
    return value;
  }
  throw new Error(`Expected 'js' or 'rust-wasm' at ${path}`);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

function parseOperation(
  value: unknown,
  path: string,
): RustCoreOperationBenchmark {
  const rec = requireRecord(value, path);
  const unit = field(rec, "unit");
  if (unit !== "ms") {
    throw new Error(`Expected unit 'ms' at ${path}.unit`);
  }
  return {
    id: requireString(rec, "id", path),
    slice: requireString(rec, "slice", path),
    label: requireString(rec, "label", path),
    unit,
    iterationsPerSample: requireNumber(rec, "iterationsPerSample", path),
    samples: requireNumber(rec, "samples", path),
    jsBaselineMs: requireNumber(rec, "jsBaselineMs", path),
    rustWasmMs: requireNumber(rec, "rustWasmMs", path),
    activeCryptoMs: requireNumber(rec, "activeCryptoMs", path),
    speedup: requireNumber(rec, "speedup", path),
    activeSpeedup: requireNumber(rec, "activeSpeedup", path),
    activeBackend: parseBackend(
      field(rec, "activeBackend"),
      `${path}.activeBackend`,
    ),
  };
}

function parseRunEntry(value: unknown, path: string): RustCoreRunEntry {
  const rec = requireRecord(value, path);
  const runtimeRec = requireRecord(field(rec, "runtime"), `${path}.runtime`);
  const wasmRec = requireRecord(field(rec, "wasm"), `${path}.wasm`);
  const cpuRaw = field(runtimeRec, "cpu");
  const cpu = typeof cpuRaw === "string" && cpuRaw.length > 0 ? cpuRaw : null;
  const prRaw = field(rec, "pr");
  const pr =
    typeof prRaw === "number" && Number.isInteger(prRaw) && prRaw > 0
      ? prRaw
      : undefined;

  const rawOps = field(rec, "operations");
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw new Error(
      `Expected non-empty operations array at ${path}.operations`,
    );
  }
  const operations = rawOps.map((item, idx) =>
    parseOperation(item, `${path}.operations[${idx}]`),
  );

  return {
    id: requireString(rec, "id", path),
    label: requireString(rec, "label", path),
    recordedAt: requireString(rec, "recordedAt", path),
    revision: requireString(rec, "revision", path),
    ...(pr === undefined ? {} : { pr }),
    runtime: {
      bun: requireString(runtimeRec, "bun", `${path}.runtime`),
      platform: requireString(runtimeRec, "platform", `${path}.runtime`),
      arch: requireString(runtimeRec, "arch", `${path}.runtime`),
      cpu,
    },
    wasm: {
      rawBytes: requireNumber(wasmRec, "rawBytes", `${path}.wasm`),
      gzipBytes: requireNumber(wasmRec, "gzipBytes", `${path}.wasm`),
    },
    geoMeanSpeedup: requireNumber(rec, "geoMeanSpeedup", path),
    activeGeoMeanSpeedup: requireNumber(rec, "activeGeoMeanSpeedup", path),
    totalJsMs: requireNumber(rec, "totalJsMs", path),
    totalRustWasmMs: requireNumber(rec, "totalRustWasmMs", path),
    totalActiveMs: requireNumber(rec, "totalActiveMs", path),
    operations,
  };
}

export async function loadRustCoreBenchmarks(
  filePath: string,
): Promise<RustCoreBenchmarkLedger> {
  const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
  const root = requireRecord(parsed, filePath);
  const schemaVersion = field(root, "schemaVersion");
  if (schemaVersion !== RUST_CORE_BENCHMARK_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported rust-core benchmark schemaVersion in ${filePath}: ${String(schemaVersion)}`,
    );
  }
  const updatedAt = requireString(root, "updatedAt", filePath);
  const rawRuns = field(root, "runs");
  if (!Array.isArray(rawRuns) || rawRuns.length === 0) {
    throw new Error(`Expected non-empty runs array in ${filePath}`);
  }
  const runs = rawRuns.map((run, idx) =>
    parseRunEntry(run, `${filePath}.runs[${idx}]`),
  );
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt,
    runs,
  };
}
