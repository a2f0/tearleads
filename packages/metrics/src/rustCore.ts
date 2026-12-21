import { readFile } from "node:fs/promises";

export const RUST_CORE_BENCHMARK_SCHEMA_VERSION = 2 as const;

export type ActiveCryptoBackend = "js" | "rust-wasm";

export interface RustCoreSuiteInfo {
  readonly id: string;
  readonly label: string;
}

/**
 * One operation of a run. `rustWasmMs` and `speedup` are `null` while the
 * operation has no Rust service: it is measured on JavaScript only.
 */
export interface RustCoreOperationBenchmark {
  readonly id: string;
  /** Id of the run's suite (one per migration slice) this operation belongs to. */
  readonly suite: string;
  readonly slice: string;
  readonly label: string;
  readonly unit: "ms";
  readonly iterationsPerSample: number;
  readonly samples: number;
  readonly jsBaselineMs: number;
  /** The run that measured `jsBaselineMs` on a JavaScript backend. */
  readonly jsBaselineRunId: string;
  readonly rustWasmMs: number | null;
  readonly activeCryptoMs: number;
  readonly speedup: number | null;
  readonly activeSpeedup: number;
  readonly activeBackend: ActiveCryptoBackend;
}

export interface RustCoreWasmSize {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly initMs?: number;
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
  /** Geometric mean of `speedup` across operations with a Rust arm. */
  readonly geoMeanSpeedup: number;
  /** Geometric mean of `activeSpeedup` across operations active on Rust/WASM. */
  readonly activeGeoMeanSpeedup: number;
  /** The three totals cover only operations with a Rust arm. */
  readonly totalJsMs: number;
  readonly totalRustWasmMs: number;
  readonly totalActiveMs: number;
  /** The suites measured, in display order. */
  readonly suites: readonly RustCoreSuiteInfo[];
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

export function requireRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  return value;
}

export function requireString(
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

export function requireNumber(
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

export function field(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

/** The Rust latency and its speedup: both recorded, or both `null`. */
function parseRustArm(
  rec: Record<string, unknown>,
  activeBackend: ActiveCryptoBackend,
  path: string,
): Pick<RustCoreOperationBenchmark, "rustWasmMs" | "speedup"> {
  const rustWasmMs = field(rec, "rustWasmMs");
  const speedup = field(rec, "speedup");
  if (rustWasmMs === null && speedup === null) {
    if (activeBackend === "rust-wasm") {
      throw new Error(
        `Expected a Rust arm for a migrated operation at ${path}`,
      );
    }
    return { rustWasmMs, speedup };
  }
  return {
    rustWasmMs: requireNumber(rec, "rustWasmMs", path),
    speedup: requireNumber(rec, "speedup", path),
  };
}

function parseOperation(
  value: unknown,
  suiteIds: ReadonlySet<string>,
  path: string,
): RustCoreOperationBenchmark {
  const rec = requireRecord(value, path);
  const unit = field(rec, "unit");
  if (unit !== "ms") {
    throw new Error(`Expected unit 'ms' at ${path}.unit`);
  }
  const suite = requireString(rec, "suite", path);
  if (!suiteIds.has(suite)) {
    throw new Error(`Unknown suite '${suite}' at ${path}.suite`);
  }
  const activeBackend = parseBackend(
    field(rec, "activeBackend"),
    `${path}.activeBackend`,
  );
  return {
    id: requireString(rec, "id", path),
    suite,
    slice: requireString(rec, "slice", path),
    label: requireString(rec, "label", path),
    unit,
    iterationsPerSample: requireNumber(rec, "iterationsPerSample", path),
    samples: requireNumber(rec, "samples", path),
    jsBaselineMs: requireNumber(rec, "jsBaselineMs", path),
    jsBaselineRunId: requireString(rec, "jsBaselineRunId", path),
    ...parseRustArm(rec, activeBackend, path),
    activeCryptoMs: requireNumber(rec, "activeCryptoMs", path),
    activeSpeedup: requireNumber(rec, "activeSpeedup", path),
    activeBackend,
  };
}

function parseSuites(value: unknown, path: string): RustCoreSuiteInfo[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Expected non-empty suites array at ${path}`);
  }
  const seen = new Set<string>();
  return value.map((item, idx) => {
    const rec = requireRecord(item, `${path}[${idx}]`);
    const id = requireString(rec, "id", `${path}[${idx}]`);
    if (seen.has(id)) {
      throw new Error(`Duplicate suite '${id}' at ${path}[${idx}]`);
    }
    seen.add(id);
    return { id, label: requireString(rec, "label", `${path}[${idx}]`) };
  });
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
  const suites = parseSuites(field(rec, "suites"), `${path}.suites`);
  const suiteIds = new Set(suites.map((suite) => suite.id));
  const operations = rawOps.map((item, idx) =>
    parseOperation(item, suiteIds, `${path}.operations[${idx}]`),
  );

  const initMsRaw = field(wasmRec, "initMs");
  if (
    initMsRaw !== undefined &&
    (typeof initMsRaw !== "number" ||
      !Number.isFinite(initMsRaw) ||
      initMsRaw < 0)
  ) {
    throw new Error(
      `Expected non-negative finite number at ${path}.wasm.initMs`,
    );
  }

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
      ...(initMsRaw === undefined ? {} : { initMs: initMsRaw }),
    },
    geoMeanSpeedup: requireNumber(rec, "geoMeanSpeedup", path),
    activeGeoMeanSpeedup: requireNumber(rec, "activeGeoMeanSpeedup", path),
    totalJsMs: requireNumber(rec, "totalJsMs", path),
    totalRustWasmMs: requireNumber(rec, "totalRustWasmMs", path),
    totalActiveMs: requireNumber(rec, "totalActiveMs", path),
    suites,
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
