import type {
  EngineWasmBlobStore,
  EngineWasmHost,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

export interface ClearableEngineBlobStore extends EngineWasmBlobStore {
  clear(): void;
}

export interface ClosableEngineBlobStore extends EngineWasmBlobStore {
  close?(): Promise<void> | void;
}

export type CoLocatedRustEngineWorkerState =
  | {
      readonly status: "closed";
      readonly lastOpenOptions: CoLocatedEngineOpenOptions | null;
      readonly pinnedStaticScopeKey: string | null;
    }
  | {
      readonly status: "open";
      readonly blobs: ClosableEngineBlobStore;
      readonly db: CoLocatedSqliteDatabase;
      readonly engine: EngineWasmHost;
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly ownedBlobs: ClearableEngineBlobStore | null;
      readonly pinnedStaticScopeKey: string | null;
      readonly scopeKey: string;
    }
  | {
      readonly status: "failed";
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly pinnedStaticScopeKey: string | null;
      readonly reason: string;
      readonly scopeKey: string;
    }
  | { readonly status: "disposed" };

export type CoLocatedRustEngineWorkerEvent =
  | {
      readonly type: "OPENED";
      readonly blobs: ClosableEngineBlobStore;
      readonly db: CoLocatedSqliteDatabase;
      readonly engine: EngineWasmHost;
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly ownedBlobs: ClearableEngineBlobStore | null;
      readonly pinStaticScope: boolean;
      readonly scopeKey: string;
    }
  | {
      readonly type: "ENGINE_FAILED";
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly reason: string;
      readonly scopeKey: string;
    }
  | {
      readonly type: "OPEN_FAILED";
      readonly attemptedOptions: CoLocatedEngineOpenOptions;
    }
  | { readonly type: "CLOSED" }
  | {
      readonly type: "DELETED";
      readonly clearLastOpenOptions: boolean;
      readonly unpinStaticScope: boolean;
    }
  | { readonly type: "DISPOSED" };

export const INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE: CoLocatedRustEngineWorkerState =
  {
    lastOpenOptions: null,
    pinnedStaticScopeKey: null,
    status: "closed",
  };

function activeOrLastOpenOptions(
  state: Exclude<
    CoLocatedRustEngineWorkerState,
    { readonly status: "disposed" }
  >,
): CoLocatedEngineOpenOptions | null {
  if (state.status === "open" || state.status === "failed") {
    return state.openOptions;
  }
  return state.lastOpenOptions;
}

function sameDatabaseScope(
  left: CoLocatedEngineOpenOptions,
  right: CoLocatedEngineOpenOptions,
): boolean {
  return left.dbName === right.dbName && left.scopeKey === right.scopeKey;
}

function retainedOpenOptionsOnOpenFailed(
  state: Exclude<
    CoLocatedRustEngineWorkerState,
    { readonly status: "disposed" }
  >,
  attemptedOptions: CoLocatedEngineOpenOptions,
): CoLocatedEngineOpenOptions | null {
  const existing = activeOrLastOpenOptions(state);
  if (existing !== null && sameDatabaseScope(existing, attemptedOptions)) {
    return existing;
  }
  return null;
}

export function transitionCoLocatedRustEngineWorkerState(
  state: CoLocatedRustEngineWorkerState,
  event: CoLocatedRustEngineWorkerEvent,
): CoLocatedRustEngineWorkerState {
  if (state.status === "disposed") {
    return state;
  }
  switch (event.type) {
    case "OPENED":
      if (state.status !== "closed" && state.status !== "failed") {
        return state;
      }
      return {
        blobs: event.blobs,
        db: event.db,
        engine: event.engine,
        openOptions: event.openOptions,
        ownedBlobs: event.ownedBlobs,
        pinnedStaticScopeKey: event.pinStaticScope
          ? event.scopeKey
          : state.pinnedStaticScopeKey,
        scopeKey: event.scopeKey,
        status: "open",
      };
    case "ENGINE_FAILED":
      if (state.status !== "open") {
        return state;
      }
      return {
        openOptions: event.openOptions,
        pinnedStaticScopeKey: state.pinnedStaticScopeKey,
        reason: event.reason,
        scopeKey: event.scopeKey,
        status: "failed",
      };
    case "OPEN_FAILED":
      return {
        lastOpenOptions: retainedOpenOptionsOnOpenFailed(
          state,
          event.attemptedOptions,
        ),
        pinnedStaticScopeKey: state.pinnedStaticScopeKey,
        status: "closed",
      };
    case "CLOSED":
      return {
        lastOpenOptions: activeOrLastOpenOptions(state),
        pinnedStaticScopeKey: state.pinnedStaticScopeKey,
        status: "closed",
      };
    case "DELETED":
      return {
        lastOpenOptions: event.clearLastOpenOptions
          ? null
          : activeOrLastOpenOptions(state),
        pinnedStaticScopeKey: event.unpinStaticScope
          ? null
          : state.pinnedStaticScopeKey,
        status: "closed",
      };
    case "DISPOSED":
      return { status: "disposed" };
  }
}
