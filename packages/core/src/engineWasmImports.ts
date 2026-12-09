import type { TearleadsEngineWasmExports } from "./engineWasmState";

const ALLOWED_WASM_IMPORT_MODULES = new Set([
  "tearleads_host",
  "wasi_snapshot_preview1",
]);

const WASI_ENOSYS = 52;
const WASI_EIO = 29;

function readNumericExport(
  exports: WebAssembly.Exports,
  name: string,
): (...args: number[]) => number {
  const candidate: unknown = exports[name];
  if (typeof candidate !== "function") {
    throw new Error(
      `Invalid tearleads-engine-wasm module: missing function export "${name}"`,
    );
  }
  return (...args: number[]): number => {
    const result: unknown = Reflect.apply(candidate, undefined, args);
    return typeof result === "number" ? result : 0;
  };
}

function readVoidExport(
  exports: WebAssembly.Exports,
  name: string,
): (...args: number[]) => void {
  const candidate: unknown = exports[name];
  if (typeof candidate !== "function") {
    throw new Error(
      `Invalid tearleads-engine-wasm module: missing function export "${name}"`,
    );
  }
  return (...args: number[]): void => {
    Reflect.apply(candidate, undefined, args);
  };
}

export function assertAllowedImports(compiled: WebAssembly.Module): void {
  for (const imp of WebAssembly.Module.imports(compiled)) {
    if (!ALLOWED_WASM_IMPORT_MODULES.has(imp.module)) {
      throw new Error(
        `tearleads-engine-wasm contains unexpected import "${imp.module}.${imp.name}"`,
      );
    }
  }
}

export function defaultFillRandom(dest: Uint8Array): void {
  const maxChunk = 65_536;
  for (let offset = 0; offset < dest.length; offset += maxChunk) {
    crypto.getRandomValues(
      dest.subarray(offset, Math.min(offset + maxChunk, dest.length)),
    );
  }
}

export function bindEngineExports(
  instance: WebAssembly.Instance,
): TearleadsEngineWasmExports {
  const memory: unknown = Reflect.get(instance.exports, "memory");
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error(
      'Invalid tearleads-engine-wasm module: missing "memory" export',
    );
  }
  const alloc = readNumericExport(instance.exports, "tearleads_engine_alloc");
  const call = readNumericExport(instance.exports, "tearleads_engine_call");
  const free = readVoidExport(instance.exports, "tearleads_engine_free");
  const resultLen = readNumericExport(
    instance.exports,
    "tearleads_engine_result_len",
  );
  const versionLen = readNumericExport(
    instance.exports,
    "tearleads_engine_version_len",
  );
  const versionPtr = readNumericExport(
    instance.exports,
    "tearleads_engine_version_ptr",
  );
  return {
    memory,
    tearleads_engine_alloc: (len) => alloc(len),
    tearleads_engine_call: (reqPtr, reqLen) => call(reqPtr, reqLen),
    tearleads_engine_free: (ptr, len) => free(ptr, len),
    tearleads_engine_result_len: () => resultLen(),
    tearleads_engine_version_len: () => versionLen(),
    tearleads_engine_version_ptr: () => versionPtr(),
  };
}

export function createWasiImports(options: {
  readonly getMemory: () => WebAssembly.Memory;
  readonly nowMs: () => number;
  readonly fillRandomSlice: (dstPtr: number, dstLen: number) => boolean;
}): WebAssembly.ModuleImports {
  return {
    clock_time_get: (
      _clockId: number,
      _precision: bigint,
      outPtr: number,
    ): number => {
      const ns = BigInt(Math.max(0, Math.floor(options.nowMs()))) * 1_000_000n;
      new DataView(options.getMemory().buffer).setBigUint64(
        outPtr >>> 0,
        ns,
        true,
      );
      return 0;
    },
    environ_get: (): number => 0,
    environ_sizes_get: (countPtr: number, bufSizePtr: number): number => {
      const view = new DataView(options.getMemory().buffer);
      view.setUint32(countPtr >>> 0, 0, true);
      view.setUint32(bufSizePtr >>> 0, 0, true);
      return 0;
    },
    fd_write: (): number => WASI_ENOSYS,
    poll_oneoff: (): number => WASI_ENOSYS,
    proc_exit: (code: number): never => {
      throw new Error(`tearleads-engine-wasm exited unexpectedly (${code})`);
    },
    random_get: (bufPtr: number, bufLen: number): number =>
      options.fillRandomSlice(bufPtr, bufLen) ? 0 : WASI_EIO,
    sched_yield: (): number => 0,
  };
}
