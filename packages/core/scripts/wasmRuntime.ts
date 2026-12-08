import type { CoreWasmTransport } from "../src/transport";

interface TearleadsWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly tearleads_wasm_alloc: (len: number) => number;
  readonly tearleads_wasm_free: (ptr: number, len: number) => void;
  readonly tearleads_wasm_dispatch: (reqPtr: number, reqLen: number) => number;
  readonly tearleads_wasm_result_len: () => number;
  readonly tearleads_wasm_core_version_ptr: () => number;
  readonly tearleads_wasm_core_version_len: () => number;
}

const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

let activeMemory: WebAssembly.Memory | undefined;
let activeExports: TearleadsWasmExports | undefined;

function readExportFunction(
  exports: WebAssembly.Exports,
  name: keyof Omit<TearleadsWasmExports, "memory">,
): (...args: number[]) => number {
  const candidate: unknown = exports[name];
  if (typeof candidate !== "function") {
    throw new Error(
      `Invalid tearleads-wasm module: missing function export "${name}"`,
    );
  }
  return candidate as (...args: number[]) => number;
}

function validateWasmExports(
  exports: WebAssembly.Exports,
): TearleadsWasmExports {
  const memory: unknown = Reflect.get(exports, "memory");
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('Invalid tearleads-wasm module: missing "memory" export');
  }
  activeMemory = memory;
  return {
    memory,
    tearleads_wasm_alloc: readExportFunction(exports, "tearleads_wasm_alloc"),
    tearleads_wasm_core_version_len: readExportFunction(
      exports,
      "tearleads_wasm_core_version_len",
    ),
    tearleads_wasm_core_version_ptr: readExportFunction(
      exports,
      "tearleads_wasm_core_version_ptr",
    ),
    tearleads_wasm_dispatch: readExportFunction(
      exports,
      "tearleads_wasm_dispatch",
    ),
    tearleads_wasm_free: readExportFunction(exports, "tearleads_wasm_free"),
    tearleads_wasm_result_len: readExportFunction(
      exports,
      "tearleads_wasm_result_len",
    ),
  };
}

function requireExports(): TearleadsWasmExports {
  if (activeExports === undefined) {
    throw new Error(
      "tearleads-wasm module is not initialized; call initSync first",
    );
  }
  return activeExports;
}

export function initSync(options: {
  readonly module: WebAssembly.Module | BufferSource;
}): TearleadsWasmExports {
  if (activeExports !== undefined) {
    return activeExports;
  }
  const compiled =
    options.module instanceof WebAssembly.Module
      ? options.module
      : new WebAssembly.Module(options.module);
  const instance = new WebAssembly.Instance(compiled, {});
  activeExports = validateWasmExports(instance.exports);
  return activeExports;
}

export function resetSync(): void {
  try {
    if (activeMemory !== undefined) {
      new Uint8Array(activeMemory.buffer).fill(0);
    }
  } catch {
    // Best-effort wipe if linear memory is already detached after a trap.
  }
  activeMemory = undefined;
  activeExports = undefined;
}

export function dispatch(requestBytes: Uint8Array): Uint8Array {
  const exports = requireExports();
  const reqLen = requestBytes.byteLength;
  let reqPtr = 0;
  let dispatched = false;
  try {
    if (reqLen > 0) {
      reqPtr = exports.tearleads_wasm_alloc(reqLen) >>> 0;
      if (reqPtr === 0) {
        throw new Error(
          `tearleads-wasm failed to allocate ${reqLen} request bytes`,
        );
      }
      new Uint8Array(exports.memory.buffer, reqPtr, reqLen).set(requestBytes);
    }
    dispatched = true;
    const respPtr = exports.tearleads_wasm_dispatch(reqPtr, reqLen) >>> 0;
    const respLen = exports.tearleads_wasm_result_len() >>> 0;
    if (respPtr === 0 || respLen === 0) {
      return new Uint8Array(0);
    }
    try {
      return new Uint8Array(exports.memory.buffer, respPtr, respLen).slice();
    } finally {
      exports.tearleads_wasm_free(respPtr, respLen);
    }
  } catch (error) {
    if (!dispatched && reqPtr !== 0 && reqLen > 0) {
      try {
        exports.tearleads_wasm_free(reqPtr, reqLen);
      } catch {
        // Best-effort cleanup; transport callers also invoke resetSync().
      }
    }
    throw error;
  }
}

export function core_version(): string {
  const exports = requireExports();
  const ptr = exports.tearleads_wasm_core_version_ptr() >>> 0;
  const len = exports.tearleads_wasm_core_version_len() >>> 0;
  if (ptr === 0 || len === 0) {
    return "";
  }
  const bytes = new Uint8Array(exports.memory.buffer, ptr, len).slice();
  return UTF8_DECODER.decode(bytes);
}

export function createWasmTransport(
  getModule: () => WebAssembly.Module | BufferSource,
): CoreWasmTransport {
  const ensureInitialized = () => {
    if (activeExports === undefined) {
      initSync({ module: getModule() });
    }
  };
  const callWithRecovery = <T>(fn: () => T): T => {
    try {
      ensureInitialized();
      return fn();
    } catch (error) {
      resetSync();
      throw error;
    }
  };
  return {
    coreVersion() {
      return callWithRecovery(() => core_version());
    },
    dispatch(requestBytes) {
      return callWithRecovery(() => dispatch(requestBytes));
    },
  };
}
