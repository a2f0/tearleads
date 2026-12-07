/**
 * Narrow binary transport contract matching the `tearleads-wasm` FFI boundary.
 *
 * Host runtimes initialize the compiled WebAssembly module in whatever way
 * fits their environment (static `.wasm` import + `createWasmTransport` on
 * Cloudflare Workers, the inline base64 loader in browsers, Capacitor,
 * Electrobun, Node, and Bun, or `loadLocalWasmTransport` in workspace tests).
 */
export interface CoreWasmTransport {
  /**
   * Executes one encoded `RpcRequest` and returns an encoded `RpcResponse`.
   *
   * Buffer ownership: `callCoreRpc` zeroes `requestBytes` immediately after
   * `dispatch` returns (or throws) and zeroes the returned response buffer
   * after copying decoded fields. Implementations must not retain references to
   * `requestBytes` and must return a freshly owned `Uint8Array` (never a cached
   * or shared view).
   */
  readonly dispatch: (requestBytes: Uint8Array) => Uint8Array;
  readonly coreVersion: () => string;
}
