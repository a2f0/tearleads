/** Exported 6-symbol C ABI surface of `tearleads_engine_wasm.wasm`. */
export interface TearleadsEngineWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly tearleads_engine_alloc: (len: number) => number;
  readonly tearleads_engine_call: (reqPtr: number, reqLen: number) => number;
  readonly tearleads_engine_free: (ptr: number, len: number) => void;
  readonly tearleads_engine_result_len: () => number;
  readonly tearleads_engine_version_len: () => number;
  readonly tearleads_engine_version_ptr: () => number;
}

/** Closed lifecycle state of one co-located `EngineWasmHost` instance. */
export type EngineWasmHostState =
  | { readonly status: "uninitialized" }
  | {
      readonly status: "ready";
      readonly exports: TearleadsEngineWasmExports;
    }
  | { readonly status: "disposed" };

/** Events driving [`transitionEngineWasmHostState`]. */
export type EngineWasmHostEvent =
  | {
      readonly type: "INITIALIZED";
      readonly exports: TearleadsEngineWasmExports;
    }
  | { readonly type: "DISPOSE" };

export const INITIAL_ENGINE_WASM_HOST_STATE: EngineWasmHostState = {
  status: "uninitialized",
};

/** Pure state transition function for `EngineWasmHost`. */
export function transitionEngineWasmHostState(
  state: EngineWasmHostState,
  event: EngineWasmHostEvent,
): EngineWasmHostState {
  switch (event.type) {
    case "INITIALIZED":
      if (state.status !== "uninitialized") {
        return state;
      }
      return { status: "ready", exports: event.exports };
    case "DISPOSE":
      return { status: "disposed" };
  }
}
