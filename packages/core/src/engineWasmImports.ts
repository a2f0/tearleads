import type { TearleadsEngineWasmExports } from "./engineWasmState";

const ALLOWED_WASM_IMPORT_MODULES = new Set([
  "tearleads_host",
  "wasi_snapshot_preview1",
]);

const WASI_CLOCK_MONOTONIC = 1;
const WASI_ENOSYS = 52;
const WASI_EIO = 29;
const WASI_STDERR_FD = 2;
const MAX_STDERR_BYTES = 4096;

const STDERR_DECODER = new TextDecoder("utf-8", { fatal: false });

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
  const protoCall = readNumericExport(
    instance.exports,
    "tearleads_engine_proto_call",
  );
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
    tearleads_engine_proto_call: (reqPtr, reqLen) => protoCall(reqPtr, reqLen),
    tearleads_engine_result_len: () => resultLen(),
    tearleads_engine_version_len: () => versionLen(),
    tearleads_engine_version_ptr: () => versionPtr(),
  };
}

function monotonicTimeMs(fallbackNowMs: () => number): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return fallbackNowMs();
}

function createStderrBuffer() {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    capture(
      buffer: ArrayBufferLike,
      iovsPtr: number,
      iovsLen: number,
      nwrittenPtr: number,
    ): number {
      const view = new DataView(buffer);
      let totalWritten = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const base = (iovsPtr >>> 0) + i * 8;
        const ptr = view.getUint32(base, true);
        const len = view.getUint32(base + 4, true);
        totalWritten += len;
        const remaining = MAX_STDERR_BYTES - bytes;
        if (remaining > 0 && len > 0) {
          const take = Math.min(len, remaining);
          chunks.push(new Uint8Array(buffer, ptr, take).slice());
          bytes += take;
        }
      }
      view.setUint32(nwrittenPtr >>> 0, totalWritten >>> 0, true);
      return 0;
    },
    take(): string {
      if (chunks.length === 0) {
        return "";
      }
      const merged = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      chunks.length = 0;
      bytes = 0;
      return STDERR_DECODER.decode(merged).trim();
    },
  };
}

export function createWasiImports(options: {
  readonly getMemory: () => WebAssembly.Memory;
  readonly nowMs: () => number;
  readonly fillRandomSlice: (dstPtr: number, dstLen: number) => boolean;
}): {
  readonly imports: WebAssembly.ModuleImports;
  readonly takeStderr: () => string;
} {
  const stderr = createStderrBuffer();
  const imports: WebAssembly.ModuleImports = {
    clock_time_get: (
      clockId: number,
      _precision: bigint,
      outPtr: number,
    ): number => {
      const ms =
        clockId === WASI_CLOCK_MONOTONIC
          ? monotonicTimeMs(options.nowMs)
          : options.nowMs();
      const ns = BigInt(Math.max(0, Math.floor(ms))) * 1_000_000n;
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
    fd_write: (
      fd: number,
      iovsPtr: number,
      iovsLen: number,
      nwrittenPtr: number,
    ): number => {
      if (fd !== WASI_STDERR_FD) {
        return WASI_ENOSYS;
      }
      return stderr.capture(
        options.getMemory().buffer,
        iovsPtr,
        iovsLen,
        nwrittenPtr,
      );
    },
    poll_oneoff: (): number => WASI_ENOSYS,
    proc_exit: (code: number): never => {
      const captured = stderr.take();
      const suffix = captured.length > 0 ? `: ${captured}` : "";
      throw new Error(
        `tearleads-engine-wasm exited unexpectedly (${code})${suffix}`,
      );
    },
    random_get: (bufPtr: number, bufLen: number): number =>
      options.fillRandomSlice(bufPtr, bufLen) ? 0 : WASI_EIO,
    sched_yield: (): number => 0,
  };

  return { imports, takeStderr: () => stderr.take() };
}
