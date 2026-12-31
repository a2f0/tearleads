import type {
  ClosableEngineBlobStore,
  CoLocatedRustEngineWorkerState,
} from "../coLocatedRustEngineWorkerMachine";
import type { CoLocatedSyncNetworkOptions } from "../coLocatedRustSyncRunner";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
  CoLocatedRustWorkerResponse,
} from "../coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedEngineOpenOptions,
} from "../protocol";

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
    message: CoLocatedRustWorkerMessage,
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
    request: CoLocatedRustWorkerRequest,
  ): Promise<CoLocatedRustWorkerResponse>;
  attach(scope: CoLocatedRustEngineWorkerScope): () => void;
  dispose(): void;
}
