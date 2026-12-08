export interface TearleadsWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly tearleads_wasm_alloc: (len: number) => number;
  readonly tearleads_wasm_free: (ptr: number, len: number) => void;
  readonly tearleads_wasm_dispatch: (reqPtr: number, reqLen: number) => number;
  readonly tearleads_wasm_result_len: () => number;
  readonly tearleads_wasm_core_version_ptr: () => number;
  readonly tearleads_wasm_core_version_len: () => number;
}

export type WasmRuntimeState =
  | { readonly status: "idle" }
  | { readonly status: "invalid"; readonly memory: WebAssembly.Memory }
  | { readonly status: "ready"; readonly exports: TearleadsWasmExports };

export type WasmRuntimeEvent =
  | { readonly type: "memoryCaptured"; readonly memory: WebAssembly.Memory }
  | { readonly type: "ready"; readonly exports: TearleadsWasmExports }
  | { readonly type: "reset" };

export const INITIAL_WASM_RUNTIME_STATE: WasmRuntimeState = {
  status: "idle",
};

export function transitionWasmRuntimeState(
  state: WasmRuntimeState,
  event: WasmRuntimeEvent,
): WasmRuntimeState {
  switch (event.type) {
    case "memoryCaptured":
      return state.status === "ready"
        ? state
        : { memory: event.memory, status: "invalid" };
    case "ready":
      return { exports: event.exports, status: "ready" };
    case "reset":
      return INITIAL_WASM_RUNTIME_STATE;
  }
}

export function getWasmRuntimeMemory(
  state: WasmRuntimeState,
): WebAssembly.Memory | undefined {
  switch (state.status) {
    case "idle":
      return undefined;
    case "invalid":
      return state.memory;
    case "ready":
      return state.exports.memory;
  }
}
