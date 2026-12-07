import type { CoreWasmTransport } from "@tearleads/core";
import type { ActiveCryptoBackend } from "./schema";

/** One benchmarked operation. Its suite file is the source of truth for its backend. */
export interface OperationSpec {
  /** Stable ledger id: JS baselines are carried between runs by this id. */
  readonly id: string;
  /** Short grouping shown beside the label, such as the algorithm. */
  readonly group: string;
  readonly label: string;
  readonly iterationsPerSample: number;
  /** What the `@tearleads/crypto` export behind `runActive` runs on today. */
  readonly activeBackend: ActiveCryptoBackend;
  /** The `@tearleads/crypto` export the product calls. */
  readonly runActive: () => void | Promise<void>;
  /**
   * The same input through `@tearleads/core` directly. Absent until the
   * operation's Rust service exists; required once `activeBackend` is
   * `rust-wasm`.
   */
  readonly runRust?: () => void | Promise<void>;
}

/** What a suite may use to reach `@tearleads/core`. */
export interface SuiteContext {
  readonly transport: CoreWasmTransport;
}

/** One migration slice's operations, with the fixtures they share. */
export interface BenchmarkSuite {
  /** Stable ledger id, such as `hash`. */
  readonly id: string;
  readonly label: string;
  /** Builds the fixtures, cross-checks them, and returns the operations. */
  readonly prepare: (
    context: SuiteContext,
  ) => Promise<readonly OperationSpec[]>;
}

/** Deterministic filler: byte `i` is `(i * multiplier + offset) mod 256`. */
export function patternBytes(
  length: number,
  multiplier = 31,
  offset = 7,
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * multiplier + offset) & 0xff;
  }
  return bytes;
}

/** Fails suite preparation when a fixture cross-check does not hold. */
export function crossCheck(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Benchmark cross-check failed: ${message}`);
  }
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}
