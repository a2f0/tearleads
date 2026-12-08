import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { median } from "../median";
import { repositoryRoot } from "../reportFiles";
import type { RustCoreWasmSize } from "./schema";

export interface SyncGlueInitModule {
  readonly initSync: (options: {
    readonly module: WebAssembly.Module | BufferSource;
  }) => unknown;
  readonly resetSync: () => void;
}

export interface WasmColdInitBreakdown {
  readonly compileMs: number;
  readonly instantiateMs: number;
  readonly totalInitMs: number;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isSyncGlueInitModule(value: unknown): value is SyncGlueInitModule {
  if (typeof value !== "object" || value === null) return false;
  return (
    typeof Reflect.get(value, "initSync") === "function" &&
    typeof Reflect.get(value, "resetSync") === "function"
  );
}

/**
 * Measures cold `new WebAssembly.Module(bytes)` compilation and `initSync`
 * instantiation latency across `samples` fresh cycles, always resetting the
 * glue state before each cycle and in `finally`.
 */
export function measureWasmColdInit(
  wasmBytes: BufferSource,
  glue: SyncGlueInitModule,
  samples = 5,
): WasmColdInitBreakdown {
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error("samples must be a positive integer");
  }
  const compileSamples: number[] = [];
  const instantiateSamples: number[] = [];
  const totalSamples: number[] = [];
  try {
    for (let i = 0; i < samples; i += 1) {
      glue.resetSync();
      const start = performance.now();
      const compiled = new WebAssembly.Module(wasmBytes);
      const afterCompile = performance.now();
      glue.initSync({ module: compiled });
      const end = performance.now();
      compileSamples.push(afterCompile - start);
      instantiateSamples.push(end - afterCompile);
      totalSamples.push(end - start);
    }
  } finally {
    glue.resetSync();
  }
  return {
    compileMs: round4(median(compileSamples)),
    instantiateMs: round4(median(instantiateSamples)),
    totalInitMs: round4(median(totalSamples)),
  };
}

/**
 * Reads `packages/core/pkg/tearleads_wasm_bg.wasm` and measures its raw size,
 * gzip size, and cold `WebAssembly.Module` + `initSync` latency.
 */
export async function readWasmMetrics(initSamples = 5): Promise<
  Omit<RustCoreWasmSize, "initMs"> & {
    readonly initMs: number;
    readonly coldInit: WasmColdInitBreakdown;
  }
> {
  const pkgDir = resolve(repositoryRoot, "packages/core/pkg");
  const wasmPath = resolve(pkgDir, "tearleads_wasm_bg.wasm");
  const syncGluePath = resolve(pkgDir, "syncGlue.js");
  let raw: Buffer;
  try {
    raw = await readFile(wasmPath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      throw new Error(
        `Missing built WASM artifact at ${wasmPath}. Run: bun run --filter @tearleads/core build`,
      );
    }
    throw error;
  }

  const glue: unknown = await import(syncGluePath);
  if (!isSyncGlueInitModule(glue)) {
    throw new Error(
      `Invalid @tearleads/core syncGlue module at ${syncGluePath}: expected initSync and resetSync exports`,
    );
  }

  const wasmBytes = new Uint8Array(raw);
  const gzipped = Bun.gzipSync(wasmBytes);
  const coldInit = measureWasmColdInit(wasmBytes, glue, initSamples);
  return {
    rawBytes: raw.byteLength,
    gzipBytes: gzipped.byteLength,
    initMs: coldInit.totalInitMs,
    coldInit,
  };
}
