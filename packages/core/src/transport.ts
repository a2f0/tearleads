/**
 * Narrow binary transport contract matching the `tearleads-wasm` FFI boundary.
 *
 * Host runtimes initialize the compiled WebAssembly module in whatever way
 * fits their environment (static `.wasm` import + `createWasmTransport` on
 * Cloudflare Workers, a separate `.wasm` download in the production web app,
 * the inline base64 loader in Capacitor, Electrobun, Node, and Bun, or
 * `loadLocalWasmTransport` in workspace tests).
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

/**
 * Asynchronous binary transport contract for remote stateful engine hosts
 * (Electrobun loopback bridge, Capacitor native plugin bridge, or future
 * out-of-process transports) executing `tearleads.core.v1.RpcRequest` bytes
 * against `tearleads_native_engine_proto_call`.
 *
 * Buffer ownership matches {@link CoreWasmTransport}: `callCoreRpcAsync`
 * zeroes `requestBytes` after `dispatch` settles and zeroes the returned
 * response buffer after copying decoded fields. Implementations must not
 * retain references to `requestBytes` after resolving and must resolve to a
 * freshly owned `Uint8Array`. An implementation may instead transfer
 * `requestBytes` to another thread, which leaves nothing here to zero; the
 * receiver then zeroes it.
 */
export interface CoreAsyncTransport {
  readonly dispatch: (requestBytes: Uint8Array) => Promise<Uint8Array>;
}

/** Transforms a synchronous method record into an async Promise-returning equivalent. */
export type AsyncifyMethods<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : T[K];
};
