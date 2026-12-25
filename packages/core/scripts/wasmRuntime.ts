import type { CoreWasmTransport } from "../src/transport";
import {
  getWasmRuntimeMemory,
  INITIAL_WASM_RUNTIME_STATE,
  type TearleadsWasmExports,
  transitionWasmRuntimeState,
  type WasmRuntimeState,
} from "./wasmRuntimeState";

const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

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
  memory: WebAssembly.Memory,
): TearleadsWasmExports {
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

function freeBestEffort(
  exports: TearleadsWasmExports,
  ptr: number,
  len: number,
): void {
  if (ptr === 0 || len === 0) return;
  try {
    exports.tearleads_wasm_free(ptr, len);
  } catch {
    // Best-effort cleanup; transport callers also invoke resetSync().
  }
}

function allocateRequestBuffer(
  exports: TearleadsWasmExports,
  requestBytes: Uint8Array,
): number {
  const reqLen = requestBytes.byteLength;
  if (reqLen === 0) return 0;
  const reqPtr = exports.tearleads_wasm_alloc(reqLen) >>> 0;
  if (reqPtr === 0) {
    throw new Error(
      `tearleads-wasm failed to allocate ${reqLen} request bytes`,
    );
  }
  try {
    new Uint8Array(exports.memory.buffer, reqPtr, reqLen).set(requestBytes);
    return reqPtr;
  } catch (error) {
    freeBestEffort(exports, reqPtr, reqLen);
    throw error;
  }
}

function dispatchWithExports(
  exports: TearleadsWasmExports,
  requestBytes: Uint8Array,
): Uint8Array {
  const reqPtr = allocateRequestBuffer(exports, requestBytes);
  const respPtr =
    exports.tearleads_wasm_dispatch(reqPtr, requestBytes.byteLength) >>> 0;
  const respLen = exports.tearleads_wasm_result_len() >>> 0;
  if (respPtr === 0 || respLen === 0) {
    return new Uint8Array(0);
  }
  try {
    return new Uint8Array(exports.memory.buffer, respPtr, respLen).slice();
  } finally {
    exports.tearleads_wasm_free(respPtr, respLen);
  }
}

function readCoreVersionFromExports(exports: TearleadsWasmExports): string {
  const ptr = exports.tearleads_wasm_core_version_ptr() >>> 0;
  const len = exports.tearleads_wasm_core_version_len() >>> 0;
  if (ptr === 0 || len === 0) {
    return "";
  }
  const bytes = new Uint8Array(exports.memory.buffer, ptr, len).slice();
  return UTF8_DECODER.decode(bytes);
}

function wipeRuntimeMemory(state: WasmRuntimeState): void {
  const memory = getWasmRuntimeMemory(state);
  if (memory === undefined) return;
  try {
    new Uint8Array(memory.buffer).fill(0);
  } catch {
    // Best-effort wipe if linear memory is already detached after a trap.
  }
}

function createWasmRuntime() {
  let runtimeState: WasmRuntimeState = INITIAL_WASM_RUNTIME_STATE;

  const requireExports = (): TearleadsWasmExports => {
    if (runtimeState.status !== "ready") {
      throw new Error(
        "tearleads-wasm module is not initialized; call initSync first",
      );
    }
    return runtimeState.exports;
  };

  const init = (options: {
    readonly module: WebAssembly.Module | BufferSource;
  }): TearleadsWasmExports => {
    if (runtimeState.status === "ready") {
      return runtimeState.exports;
    }
    const compiled =
      options.module instanceof WebAssembly.Module
        ? options.module
        : new WebAssembly.Module(options.module);
    const instance = new WebAssembly.Instance(compiled, {});
    const memory: unknown = Reflect.get(instance.exports, "memory");
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new Error('Invalid tearleads-wasm module: missing "memory" export');
    }
    runtimeState = transitionWasmRuntimeState(runtimeState, {
      memory,
      type: "memoryCaptured",
    });
    const exports = validateWasmExports(instance.exports, memory);
    runtimeState = transitionWasmRuntimeState(runtimeState, {
      exports,
      type: "ready",
    });
    return exports;
  };

  const reset = (): void => {
    wipeRuntimeMemory(runtimeState);
    runtimeState = transitionWasmRuntimeState(runtimeState, { type: "reset" });
  };

  const dispatchBytes = (requestBytes: Uint8Array): Uint8Array =>
    dispatchWithExports(requireExports(), requestBytes);

  const readCoreVersion = (): string =>
    readCoreVersionFromExports(requireExports());

  const transportFor = (
    getModule: () => WebAssembly.Module | BufferSource,
  ): CoreWasmTransport => {
    const callWithRecovery = <T>(fn: () => T): T => {
      try {
        if (runtimeState.status !== "ready") {
          init({ module: getModule() });
        }
        return fn();
      } catch (error) {
        reset();
        throw error;
      }
    };
    return {
      coreVersion: () => callWithRecovery(readCoreVersion),
      dispatch: (requestBytes) =>
        callWithRecovery(() => dispatchBytes(requestBytes)),
    };
  };

  return {
    core_version: readCoreVersion,
    createWasmTransport: transportFor,
    dispatch: dispatchBytes,
    initSync: init,
    resetSync: reset,
  };
}

const defaultRuntime = createWasmRuntime();

export const initSync = defaultRuntime.initSync;
export const resetSync = defaultRuntime.resetSync;
export const dispatch = defaultRuntime.dispatch;
export const core_version = defaultRuntime.core_version;
export const createWasmTransport = defaultRuntime.createWasmTransport;

/**
 * Creates a transport backed by its own isolated `WasmRuntimeState`, so two
 * distinct compiled modules (such as the full core and slim page-helpers WASM)
 * can coexist in the same JS runtime without sharing instance state.
 */
export function createIsolatedWasmTransport(
  getModule: () => WebAssembly.Module | BufferSource,
): CoreWasmTransport {
  return createWasmRuntime().createWasmTransport(getModule);
}
