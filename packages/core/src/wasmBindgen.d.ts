import type { CoreWasmTransport } from "./transport";

export declare function createIsolatedWasmTransport(
  getModule: () => WebAssembly.Module | BufferSource,
): CoreWasmTransport;

export declare function createWasmTransport(
  getModule: () => WebAssembly.Module | BufferSource,
): CoreWasmTransport;

export declare function initSync(options: {
  readonly module: WebAssembly.Module | BufferSource;
}): unknown;

export declare function resetSync(): void;

export declare function dispatch(requestBytes: Uint8Array): Uint8Array;

export declare function core_version(): string;
