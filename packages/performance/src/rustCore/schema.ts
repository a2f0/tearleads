/**
 * Committed Rust/WASM vs JS benchmark ledger schema
 * (`packages/performance/results/rust-core/benchmarks.json`).
 *
 * Each recorded run measures Tearleads' active `@tearleads/crypto` exports,
 * grouped into one suite per migration slice. An operation whose Rust service
 * exists is also measured through `@tearleads/core` (Rust WASM + Protobuf FFI)
 * on the same input; one that has not migrated records only its JavaScript
 * latency. The run also records the WASM binary size, so each slice shows
 * measurable before/after progress on `metrics.tearleads.com`.
 */

export const RUST_CORE_BENCHMARK_SCHEMA_VERSION = 2 as const;

export type ActiveCryptoBackend = "js" | "rust-wasm";

export interface RustCoreSuiteInfo {
  readonly id: string;
  readonly label: string;
}

export interface RustCoreOperationBenchmark {
  readonly id: string;
  /** Id of the run's suite this operation belongs to. */
  readonly suite: string;
  /** Short grouping within the suite, such as the algorithm. */
  readonly slice: string;
  readonly label: string;
  readonly unit: "ms";
  readonly iterationsPerSample: number;
  readonly samples: number;
  /**
   * Median per-operation latency in ms of the JavaScript implementation,
   * carried from `jsBaselineRunId` so it outlives the JavaScript code.
   */
  readonly jsBaselineMs: number;
  /** The earliest run that measured this operation on a JavaScript backend. */
  readonly jsBaselineRunId: string;
  /**
   * Median per-operation latency in ms through `@tearleads/core` directly, or
   * `null` while the operation has no Rust service.
   */
  readonly rustWasmMs: number | null;
  /** Median per-operation latency in ms for Tearleads' active `@tearleads/crypto` export. */
  readonly activeCryptoMs: number;
  /** `jsBaselineMs / rustWasmMs`, or `null` while there is no Rust service. */
  readonly speedup: number | null;
  /** Speedup of active `@tearleads/crypto` over the JS baseline (`jsBaselineMs / activeCryptoMs`). */
  readonly activeSpeedup: number;
  /** Backend currently powering the active `@tearleads/crypto` export. */
  readonly activeBackend: ActiveCryptoBackend;
}

export interface RustCoreWasmSize {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  /** Median cold `new WebAssembly.Module` + `initSync` time in ms, when measured. */
  readonly initMs?: number;
}

export interface RustCoreRuntimeInfo {
  readonly bun: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpu: string | null;
}

/**
 * Totals of one run. The Rust/WASM figures cover only compared operations
 * (those with a Rust arm) and the active figure only migrated ones (those
 * whose active backend is `rust-wasm`), so operations still on JavaScript
 * never dilute a speedup.
 */
export interface RustCoreRunTotals {
  /** Geometric mean of `speedup` across compared operations; 1 when none. */
  readonly geoMeanSpeedup: number;
  /** Geometric mean of `activeSpeedup` across migrated operations; 1 when none. */
  readonly activeGeoMeanSpeedup: number;
  /** JS baseline time for one pass of every compared operation (ms). */
  readonly totalJsMs: number;
  /** Rust/WASM time for one pass of every compared operation (ms). */
  readonly totalRustWasmMs: number;
  /** Active `@tearleads/crypto` time for one pass of every compared operation (ms). */
  readonly totalActiveMs: number;
}

export interface RustCoreRunEntry extends RustCoreRunTotals {
  readonly id: string;
  readonly label: string;
  readonly recordedAt: string;
  readonly revision: string;
  readonly pr?: number;
  readonly runtime: RustCoreRuntimeInfo;
  readonly wasm: RustCoreWasmSize;
  /** The suites measured, in display order. */
  readonly suites: readonly RustCoreSuiteInfo[];
  readonly operations: readonly RustCoreOperationBenchmark[];
}

export interface RustCoreBenchmarkLedger {
  readonly schemaVersion: typeof RUST_CORE_BENCHMARK_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly runs: readonly RustCoreRunEntry[];
}
