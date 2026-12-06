import { median } from "../median";
import {
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreBenchmarkLedger,
  type RustCoreOperationBenchmark,
  type RustCoreRunEntry,
} from "./schema";

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Measures the median per-operation latency in milliseconds across `samples`
 * batches of `iterations` executions after `warmup` unmeasured runs.
 */
export async function measureMedianOpMs(
  fn: () => void | Promise<void>,
  iterations: number,
  samples: number,
  warmup = 2,
): Promise<number> {
  if (iterations < 1 || samples < 1) {
    throw new Error("iterations and samples must be at least 1");
  }
  for (let i = 0; i < warmup; i++) {
    await fn();
  }
  const perOpSamples: number[] = [];
  for (let s = 0; s < samples; s++) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      await fn();
    }
    const elapsedMs = performance.now() - start;
    perOpSamples.push(elapsedMs / iterations);
  }
  return round4(median(perOpSamples));
}

export function computeGeoMean(values: readonly number[]): number {
  if (values.length === 0) return 1;
  let logSum = 0;
  for (const value of values) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new Error(
        `Expected positive finite value for geometric mean, got ${value}`,
      );
    }
    logSum += Math.log(value);
  }
  return round2(Math.exp(logSum / values.length));
}

export function summarizeRunTotals(
  operations: readonly RustCoreOperationBenchmark[],
): {
  readonly geoMeanSpeedup: number;
  readonly activeGeoMeanSpeedup: number;
  readonly totalJsMs: number;
  readonly totalRustWasmMs: number;
  readonly totalActiveMs: number;
} {
  const totalJsMs = round4(
    operations.reduce((sum, op) => sum + op.jsBaselineMs, 0),
  );
  const totalRustWasmMs = round4(
    operations.reduce((sum, op) => sum + op.rustWasmMs, 0),
  );
  const totalActiveMs = round4(
    operations.reduce((sum, op) => sum + op.activeCryptoMs, 0),
  );
  return {
    geoMeanSpeedup: computeGeoMean(operations.map((op) => op.speedup)),
    activeGeoMeanSpeedup: computeGeoMean(
      operations.map((op) => op.activeSpeedup),
    ),
    totalJsMs,
    totalRustWasmMs,
    totalActiveMs,
  };
}

export function parseExistingLedger(
  rawJson: string,
  sourcePath: string,
): RustCoreBenchmarkLedger {
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid rust-core benchmark ledger at ${sourcePath}`);
  }
  const schemaVersion = Reflect.get(parsed, "schemaVersion");
  if (schemaVersion !== RUST_CORE_BENCHMARK_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported rust-core ledger schemaVersion in ${sourcePath}: ${String(schemaVersion)}`,
    );
  }
  const updatedAt = Reflect.get(parsed, "updatedAt");
  const rawRuns = Reflect.get(parsed, "runs");
  if (typeof updatedAt !== "string" || !Array.isArray(rawRuns)) {
    throw new Error(`Malformed rust-core benchmark ledger at ${sourcePath}`);
  }
  const runs: RustCoreRunEntry[] = rawRuns.map((entry, idx) =>
    validateRunEntry(entry, `${sourcePath}.runs[${idx}]`),
  );
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt,
    runs,
  };
}

function validateRunEntry(entry: unknown, path: string): RustCoreRunEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`Expected object at ${path}`);
  }
  const id = Reflect.get(entry, "id");
  const label = Reflect.get(entry, "label");
  const recordedAt = Reflect.get(entry, "recordedAt");
  const revision = Reflect.get(entry, "revision");
  const runtime = Reflect.get(entry, "runtime");
  const wasm = Reflect.get(entry, "wasm");
  const rawOps = Reflect.get(entry, "operations");
  if (
    typeof id !== "string" ||
    typeof label !== "string" ||
    typeof recordedAt !== "string" ||
    typeof revision !== "string" ||
    typeof runtime !== "object" ||
    runtime === null ||
    typeof wasm !== "object" ||
    wasm === null ||
    !Array.isArray(rawOps) ||
    rawOps.length === 0
  ) {
    throw new Error(`Malformed run entry at ${path}`);
  }
  const operations = rawOps.map((op, idx) =>
    validateOperation(op, `${path}.operations[${idx}]`),
  );
  const prRaw = Reflect.get(entry, "pr");
  const pr =
    typeof prRaw === "number" && Number.isInteger(prRaw) && prRaw > 0
      ? prRaw
      : undefined;
  const bun = Reflect.get(runtime, "bun");
  const platform = Reflect.get(runtime, "platform");
  const arch = Reflect.get(runtime, "arch");
  const cpuRaw = Reflect.get(runtime, "cpu");
  const rawBytes = Reflect.get(wasm, "rawBytes");
  const gzipBytes = Reflect.get(wasm, "gzipBytes");
  if (
    typeof bun !== "string" ||
    typeof platform !== "string" ||
    typeof arch !== "string" ||
    typeof rawBytes !== "number" ||
    typeof gzipBytes !== "number"
  ) {
    throw new Error(`Malformed runtime/wasm metadata at ${path}`);
  }
  return {
    id,
    label,
    recordedAt,
    revision,
    ...(pr === undefined ? {} : { pr }),
    runtime: {
      bun,
      platform,
      arch,
      cpu: typeof cpuRaw === "string" && cpuRaw.length > 0 ? cpuRaw : null,
    },
    wasm: { rawBytes, gzipBytes },
    ...summarizeRunTotals(operations),
    operations,
  };
}

function validateOperation(
  op: unknown,
  path: string,
): RustCoreOperationBenchmark {
  if (typeof op !== "object" || op === null || Array.isArray(op)) {
    throw new Error(`Expected object at ${path}`);
  }
  const id = Reflect.get(op, "id");
  const slice = Reflect.get(op, "slice");
  const label = Reflect.get(op, "label");
  const unit = Reflect.get(op, "unit");
  const iterationsPerSample = Reflect.get(op, "iterationsPerSample");
  const samples = Reflect.get(op, "samples");
  const jsBaselineMs = Reflect.get(op, "jsBaselineMs");
  const rustWasmMs = Reflect.get(op, "rustWasmMs");
  const activeCryptoMs = Reflect.get(op, "activeCryptoMs");
  const speedup = Reflect.get(op, "speedup");
  const activeSpeedup = Reflect.get(op, "activeSpeedup");
  const activeBackend = Reflect.get(op, "activeBackend");
  if (
    typeof id !== "string" ||
    typeof slice !== "string" ||
    typeof label !== "string" ||
    unit !== "ms" ||
    typeof iterationsPerSample !== "number" ||
    typeof samples !== "number" ||
    typeof jsBaselineMs !== "number" ||
    typeof rustWasmMs !== "number" ||
    typeof activeCryptoMs !== "number" ||
    typeof speedup !== "number" ||
    typeof activeSpeedup !== "number" ||
    (activeBackend !== "js" && activeBackend !== "rust-wasm")
  ) {
    throw new Error(`Malformed operation benchmark at ${path}`);
  }
  return {
    id,
    slice,
    label,
    unit,
    iterationsPerSample,
    samples,
    jsBaselineMs,
    rustWasmMs,
    activeCryptoMs,
    speedup,
    activeSpeedup,
    activeBackend,
  };
}

export function upsertBenchmarkRun(
  existing: RustCoreBenchmarkLedger | null,
  entry: RustCoreRunEntry,
): RustCoreBenchmarkLedger {
  const runs = existing ? [...existing.runs] : [];
  const index = runs.findIndex((run) => run.id === entry.id);
  if (index >= 0) {
    runs[index] = entry;
  } else {
    runs.push(entry);
  }
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt: entry.recordedAt,
    runs,
  };
}
