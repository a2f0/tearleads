/**
 * Narrow binary transport contract matching the `tearleads-wasm` FFI boundary.
 *
 * Host runtimes initialize the compiled WebAssembly module in whatever way
 * fits their environment (`initSync({ module })` on Cloudflare Workers,
 * `init(urlOrBytes)` in browsers/Capacitor/Electrobun, or
 * `loadLocalWasmTransport` in Bun/Node) and pass its `dispatch` function here.
 */
export interface CoreWasmTransport {
  readonly dispatch: (requestBytes: Uint8Array) => Uint8Array;
  readonly coreVersion: () => string;
}
