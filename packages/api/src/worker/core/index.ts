// Wrangler aliases `@tearleads/core/wasm` to this module. Cloudflare Workers
// forbid compiling WebAssembly from bytes at runtime, so the web build is
// initialized synchronously from the module Wrangler compiles at deploy time.
import type { CoreWasmTransport } from "@tearleads/core";
import {
  core_version,
  dispatch,
  initSync,
} from "@tearleads/core/pkg/tearleads_wasm.js";
import wasmModule from "@tearleads/core/pkg/tearleads_wasm_bg.wasm";

initSync({ module: wasmModule });

export const defaultCoreTransport: CoreWasmTransport = {
  dispatch: (requestBytes) => dispatch(requestBytes),
  coreVersion: () => core_version(),
};
