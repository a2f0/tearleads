import {
  createDocumentProjectorServiceClient,
  createRuntimeViewModelServiceClient,
  createSliceViewModelServiceClient,
  createViewModelServiceClient,
  type DocumentProjectorServiceClient,
  ErrorCode,
  type RuntimeViewModelServiceClient,
  type SliceId,
  type SliceViewModelServiceClient,
  TearleadsCoreError,
  type ViewModelServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let runtimeViewModelClient: RuntimeViewModelServiceClient | null = null;
let documentProjectorClient: DocumentProjectorServiceClient | null = null;
let sliceViewModelClient: SliceViewModelServiceClient | null = null;
let viewModelSessionClient: ViewModelServiceClient | null = null;
let sharedAppViewModelHub: RustViewModelSliceHub | null = null;

const INVALID_ARGUMENT_PREFIX = "invalid argument: ";

/**
 * Shared synchronous `RuntimeViewModelService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustRuntimeViewModelClient(): RuntimeViewModelServiceClient {
  runtimeViewModelClient ??=
    createRuntimeViewModelServiceClient(defaultCoreTransport);
  return runtimeViewModelClient;
}

/**
 * Shared synchronous `DocumentProjectorService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustDocumentProjectorClient(): DocumentProjectorServiceClient {
  documentProjectorClient ??=
    createDocumentProjectorServiceClient(defaultCoreTransport);
  return documentProjectorClient;
}

/**
 * Shared synchronous `SliceViewModelService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustSliceViewModelClient(): SliceViewModelServiceClient {
  sliceViewModelClient ??=
    createSliceViewModelServiceClient(defaultCoreTransport);
  return sliceViewModelClient;
}

/**
 * Shared synchronous `ViewModelService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
function getRustViewModelSessionClient(): ViewModelServiceClient {
  viewModelSessionClient ??= createViewModelServiceClient(defaultCoreTransport);
  return viewModelSessionClient;
}

/**
 * Versioned slice snapshot returned by slice-scoped Rust ViewModel stores
 * (`(rev, ViewState)` contract from #3702).
 */
export interface VersionedSliceSnapshot<TState> {
  readonly revision: bigint;
  readonly state: TState;
}

/**
 * Slice-scoped revision tracker backed by a Rust `ViewModelSession`.
 * Touching one slice only bumps that slice's revision and notifies subscribers
 * registered on that slice.
 */
export interface RustViewModelSliceHub {
  dispose(): void;
  getSliceRevision(slice: SliceId): bigint;
  subscribeSlice(slice: SliceId, listener: () => void): () => void;
  touchSlices(slices: ReadonlyArray<SliceId>): ReadonlyMap<SliceId, bigint>;
}

/**
 * Creates a lazy Rust-backed `ViewModelSession` hub for `scopeKey`.
 * Session allocation defers until the first read or touch so module load never
 * evaluates WASM eagerly.
 */
export function createRustViewModelSliceHub(
  scopeKey: string,
): RustViewModelSliceHub {
  let sessionId: bigint | null = null;
  let disposed = false;
  const revisions = new Map<SliceId, bigint>();
  const listenersBySlice = new Map<SliceId, Set<() => void>>();

  function ensureSession(): bigint {
    if (disposed) {
      throw new Error(`ViewModel session for scope "${scopeKey}" is disposed`);
    }
    if (sessionId !== null) {
      return sessionId;
    }
    const created = getRustViewModelSessionClient().createViewModelSession({
      scopeKey,
    });
    sessionId = created.sessionId;
    for (const entry of created.revisions) {
      revisions.set(entry.slice, entry.revision);
    }
    return sessionId;
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (sessionId !== null) {
        getRustViewModelSessionClient().disposeViewModelSession({
          scopeKey,
          sessionId,
        });
        sessionId = null;
      }
      listenersBySlice.clear();
    },
    getSliceRevision(slice) {
      ensureSession();
      return revisions.get(slice) ?? 0n;
    },
    subscribeSlice(slice, listener) {
      let bucket = listenersBySlice.get(slice);
      if (!bucket) {
        bucket = new Set();
        listenersBySlice.set(slice, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) {
          listenersBySlice.delete(slice);
        }
      };
    },
    touchSlices(slices) {
      const updated = new Map<SliceId, bigint>();
      if (slices.length === 0) {
        return updated;
      }
      const activeSessionId = ensureSession();
      const response = getRustViewModelSessionClient().touchSlices({
        scopeKey,
        sessionId: activeSessionId,
        slices: [...slices],
      });
      for (const dirty of response.dirtyRevisions) {
        revisions.set(dirty.slice, dirty.revision);
        updated.set(dirty.slice, dirty.revision);
      }
      for (const dirty of response.dirtyRevisions) {
        const bucket = listenersBySlice.get(dirty.slice);
        if (!bucket) continue;
        for (const listener of [...bucket]) {
          listener();
        }
      }
      return updated;
    },
  };
}

/**
 * Shared application-wide `RustViewModelSliceHub` (one Rust session shared
 * across all slices so store instances never exhaust the bounded session pool).
 */
export function getSharedAppViewModelHub(): RustViewModelSliceHub {
  sharedAppViewModelHub ??= createRustViewModelSliceHub("app-viewmodel");
  return sharedAppViewModelHub;
}

/**
 * One store's slice-scoped state holder backed by a `RustViewModelSliceHub`.
 */
export interface RustSliceStore<TState> {
  getSnapshot(): TState;
  getVersionedSnapshot(): VersionedSliceSnapshot<TState>;
  publish(nextState: TState): VersionedSliceSnapshot<TState>;
  readonly slice: SliceId;
  subscribe(listener: () => void): () => void;
}

export function createRustSliceStore<TState>(
  hub: RustViewModelSliceHub,
  slice: SliceId,
  initialState: TState,
): RustSliceStore<TState> {
  let current: VersionedSliceSnapshot<TState> = {
    revision: 0n,
    state: initialState,
  };
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => current.state,
    getVersionedSnapshot: () => current,
    publish(nextState) {
      if (Object.is(current.state, nextState)) {
        return current;
      }
      const dirty = hub.touchSlices([slice]);
      const revision = dirty.get(slice) ?? current.revision + 1n;
      current = { revision, state: nextState };
      for (const listener of [...listeners]) {
        listener();
      }
      return current;
    },
    slice,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Unwraps a `ViewModelError::InvalidArgument` RPC failure into a plain `Error`
 * carrying the domain message.
 */
export function unwrapRustViewModelInvalidArgument<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof TearleadsCoreError &&
      error.code === ErrorCode.INVALID_ARGUMENT
    ) {
      const message = error.message.startsWith(INVALID_ARGUMENT_PREFIX)
        ? error.message.slice(INVALID_ARGUMENT_PREFIX.length)
        : error.message;
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}
