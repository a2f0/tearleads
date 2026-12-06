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
