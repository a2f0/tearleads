import type {
  ClosableEngineBlobStore,
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResponse,
  CoLocatedRustEngineWorkerMessage,
  CoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import type { CoLocatedSyncNetworkOptions } from "./coLocatedRustSyncRunner";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedEngineOpenOptions,
} from "./protocol";

export interface CoLocatedRustEngineWorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener?(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  postMessage(
    message: CoLocatedRustEngineWorkerMessage,
    transfer?: Transferable[],
  ): void;
}

export interface CreateCoLocatedRustEngineWorkerHostOptions {
  readonly backend: CoLocatedDatabaseBackend;
  readonly wasmModule:
    | WebAssembly.Module
    | BufferSource
    | (() => Promise<WebAssembly.Module | BufferSource>);
  /** Synchronous blob store (or per-open factory); static stores stay pinned to their first `scopeKey` until purged. */
  readonly blobs?:
    | ClosableEngineBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<ClosableEngineBlobStore> | ClosableEngineBlobStore);
  /** Explicit 32-byte AES-256-GCM key (or factory); defaults to HKDF-SHA-256 over `(key, scopeKey)`. */
  readonly blobKey?:
    | Uint8Array
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<Uint8Array> | Uint8Array);
  /** Hook invoked during `delete` to purge caller-managed blob storage for `scopeKey`. */
  readonly deleteBlobs?: (
    scopeKey: string,
    persistence?: CoLocatedEngineOpenOptions["persistence"],
  ) => Promise<void> | void;
  /** Device-local CRDT peer seed (required for non-memory opens so Loro peers stay stable). */
  readonly runtimePeerSeed?: string;
  readonly nowMs?: () => number;
  readonly fillRandomBytes?: (dest: Uint8Array) => void;
  /** Async `fetch`, `WebSocket`, timer, and invalidation callbacks driving `WasmSyncRuntime`. */
  readonly syncNetwork?: CoLocatedSyncNetworkOptions;
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). Defaults to `false`. */
  readonly allowLocalSeeding?: boolean;
}

export interface CoLocatedRustEngineWorkerHost {
  readonly state: CoLocatedRustEngineWorkerState;
  dispatch(
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResponse>;
  attach(scope: CoLocatedRustEngineWorkerScope): () => void;
  dispose(): void;
}
