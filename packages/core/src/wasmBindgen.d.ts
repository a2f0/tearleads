export declare function initSync(options: {
  readonly module: WebAssembly.Module | BufferSource;
}): unknown;

export declare function dispatch(requestBytes: Uint8Array): Uint8Array;

export declare function core_version(): string;
