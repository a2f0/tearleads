import type { RustCoreOperationBenchmark, RustCoreRunEntry } from "./schema";
import { summarizeRunTotals } from "./stats";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** An operation with a Rust arm, on the `pqc` suite. */
export function comparedOp(
  id: string,
  jsBaselineMs: number,
  rustWasmMs: number,
  activeCryptoMs: number,
  activeBackend: "js" | "rust-wasm" = "js",
): RustCoreOperationBenchmark {
  return {
    id,
    suite: "pqc",
    slice: "ML-DSA-87",
    label: id,
    unit: "ms",
    iterationsPerSample: 10,
    samples: 5,
    jsBaselineMs,
    jsBaselineRunId: "000-baseline",
    rustWasmMs,
    activeCryptoMs,
    speedup: round2(jsBaselineMs / rustWasmMs),
    activeSpeedup: round2(jsBaselineMs / activeCryptoMs),
    activeBackend,
  };
}

/** An operation still on JavaScript with no Rust service, on the `hash` suite. */
export function jsOnlyOp(
  id: string,
  jsBaselineMs: number,
  activeCryptoMs = jsBaselineMs,
): RustCoreOperationBenchmark {
  return {
    id,
    suite: "hash",
    slice: "SHA-256",
    label: id,
    unit: "ms",
    iterationsPerSample: 10,
    samples: 5,
    jsBaselineMs,
    jsBaselineRunId: "000-baseline",
    rustWasmMs: null,
    activeCryptoMs,
    speedup: null,
    activeSpeedup: round2(jsBaselineMs / activeCryptoMs),
    activeBackend: "js",
  };
}

export function runEntry(
  id: string,
  operations: readonly RustCoreOperationBenchmark[],
): RustCoreRunEntry {
  return {
    id,
    label: id,
    recordedAt: "2026-12-06T00:00:00.000Z",
    revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64", cpu: null },
    wasm: { rawBytes: 111821, gzipBytes: 48416 },
    ...summarizeRunTotals(operations),
    suites: [
      { id: "pqc", label: "Post-quantum" },
      { id: "hash", label: "Hashing" },
    ],
    operations,
  };
}
