// Wrangler aliases `@tearleads/core/wasm` to this module. Cloudflare Workers
// forbid compiling WebAssembly from bytes at runtime, so the web build is
// initialized synchronously from the module Wrangler compiles at deploy time.
import type { CoreWasmTransport } from "@tearleads/core";
import { createWasmTransport } from "@tearleads/core/pkg/syncGlue.js";
import wasmModule from "@tearleads/core/pkg/tearleads_wasm_bg.wasm";

export const defaultCoreTransport: CoreWasmTransport = createWasmTransport(
  () => wasmModule,
);
