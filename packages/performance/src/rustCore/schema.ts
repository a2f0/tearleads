/**
 * Committed Rust/WASM vs JS benchmark ledger schema
 * (`packages/performance/results/rust-core/benchmarks.json`).
 *
 * Each recorded run benchmarks Tearleads' active `@tearleads/crypto` exports
 * against `@tearleads/core` (Rust WASM + Protobuf FFI) on identical inputs and
 * records WASM binary size so migration slices show measurable before/after
 * progress on `metrics.tearleads.com`.
 */

export const RUST_CORE_BENCHMARK_SCHEMA_VERSION = 1 as const;

export type ActiveCryptoBackend = "js" | "rust-wasm";

export interface RustCoreOperationBenchmark {
  readonly id: string;
  readonly slice: string;
  readonly label: string;
  readonly unit: "ms";
  readonly iterationsPerSample: number;
  readonly samples: number;
  /** Median per-operation latency in ms for the JS baseline (`@noble/post-quantum`). */
  readonly jsBaselineMs: number;
  /** Median per-operation latency in ms for `@tearleads/core` (Rust WASM + Protobuf FFI). */
  readonly rustWasmMs: number;
  /** Median per-operation latency in ms for Tearleads' active `@tearleads/crypto` export. */
  readonly activeCryptoMs: number;
  /** Speedup of Rust/WASM over the JS baseline (`jsBaselineMs / rustWasmMs`). */
  readonly speedup: number;
  /** Speedup of active `@tearleads/crypto` over the JS baseline (`jsBaselineMs / activeCryptoMs`). */
  readonly activeSpeedup: number;
  /** Backend currently powering the active `@tearleads/crypto` export. */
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
  /** Geometric mean speedup of Rust/WASM over JS baseline across all operations. */
  readonly geoMeanSpeedup: number;
  /** Geometric mean speedup of active `@tearleads/crypto` over JS baseline. */
  readonly activeGeoMeanSpeedup: number;
  /** Total JS baseline time for one pass of every benchmarked operation (ms). */
  readonly totalJsMs: number;
  /** Total Rust/WASM time for one pass of every benchmarked operation (ms). */
  readonly totalRustWasmMs: number;
  /** Total active `@tearleads/crypto` time for one pass of every benchmarked operation (ms). */
  readonly totalActiveMs: number;
  readonly operations: readonly RustCoreOperationBenchmark[];
}

export interface RustCoreBenchmarkLedger {
  readonly schemaVersion: typeof RUST_CORE_BENCHMARK_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly runs: readonly RustCoreRunEntry[];
}
