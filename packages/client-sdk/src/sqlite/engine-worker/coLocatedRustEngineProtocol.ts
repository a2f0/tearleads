import type {
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmBlobStore,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmHost,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "@tearleads/core/engine-wasm";
import {
  hasValidMethodPayload,
  isPlainRecord,
  KNOWN_ENGINE_METHODS,
  prop,
} from "./coLocatedRustEngineValidators";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

export interface ClearableEngineBlobStore extends EngineWasmBlobStore {
  clear(): void;
}

export type CoLocatedRustEngineRequest =
  | {
      readonly id: number;
      readonly method: "open";
      readonly options: CoLocatedEngineOpenOptions;
    }
  | { readonly id: number; readonly method: "version" }
  | { readonly id: number; readonly method: "migrateSchema" }
  | {
      readonly id: number;
      readonly method: "upsertContainer";
      readonly params: EngineWasmContainerInput;
    }
  | {
      readonly id: number;
      readonly method: "listContainers";
      readonly organizationId?: string;
    }
  | {
      readonly id: number;
      readonly method: "saveDocument";
      readonly params: Omit<EngineWasmSaveDocumentInput, "runtimePeerSeed">;
    }
  | {
      readonly id: number;
      readonly method: "readDocument";
      readonly localId: string;
    }
  | {
      readonly id: number;
      readonly method: "listDocuments";
      readonly containerId: string;
    }
  | {
      readonly id: number;
      readonly method: "searchDocuments";
      readonly query: string;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "queryCalendar";
      readonly startDate: string;
      readonly endDate: string;
    }
  | {
      readonly id: number;
      readonly method: "writeBlob";
      readonly storageKey: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly id: number;
      readonly method: "readBlob";
      readonly storageKey: string;
    }
  | {
      readonly id: number;
      readonly method: "exportBackup";
      readonly options: EngineWasmBackupExportOptions;
    }
  | {
      readonly id: number;
      readonly method: "inspectBackup";
      readonly archiveBytes: Uint8Array;
      readonly password?: string;
    }
  | {
      readonly id: number;
      readonly method: "restoreBackup";
      readonly archiveBytes: Uint8Array;
      readonly options?: EngineWasmBackupRestoreOptions;
    }
  | { readonly id: number; readonly method: "close" }
  | {
      readonly id: number;
      readonly method: "delete";
      /** Optional explicit scope/DB options for deleting an unopened or failed-open database. */
      readonly options?: CoLocatedEngineOpenOptions;
    };

export type CoLocatedRustEngineResultPayload =
  | { readonly kind: "opened"; readonly version: EngineWasmVersionInfo }
  | { readonly kind: "version"; readonly version: EngineWasmVersionInfo }
  | { readonly kind: "migrated"; readonly result: EngineWasmMigrateResult }
  | { readonly kind: "containerUpserted"; readonly id: string }
  | {
      readonly kind: "containers";
      readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
    }
  | {
      readonly kind: "documentSaved";
      readonly result: EngineWasmSaveDocumentResult;
    }
  | {
      readonly kind: "documentRead";
      readonly document: EngineWasmReadDocumentResult;
    }
  | {
      readonly kind: "documents";
      readonly documents: ReadonlyArray<EngineWasmDocumentSummary>;
    }
  | {
      readonly kind: "searchResults";
      readonly localIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "calendarItems";
      readonly items: ReadonlyArray<EngineWasmCalendarItem>;
    }
  | { readonly kind: "blobWritten"; readonly byteLength: number }
  | { readonly kind: "blobRead"; readonly bytes: Uint8Array | null }
  | {
      readonly kind: "backupExported";
      readonly result: EngineWasmBackupExportResult;
    }
  | {
      readonly kind: "backupInspected";
      readonly result: EngineWasmBackupInspectResult;
    }
  | {
      readonly kind: "backupRestored";
      readonly result: EngineWasmBackupRestoreResult;
    }
  | { readonly kind: "closed" }
  | { readonly kind: "deleted" };

export type CoLocatedRustEngineResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly payload: CoLocatedRustEngineResultPayload;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

export type CoLocatedRustEngineWorkerState =
  | {
      readonly status: "closed";
      readonly lastOpenOptions: CoLocatedEngineOpenOptions | null;
      readonly pinnedStaticScopeKey: string | null;
    }
  | {
      readonly status: "open";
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

function retainedOpenOptionsOnOpenFailed(
  state: Exclude<
    CoLocatedRustEngineWorkerState,
    { readonly status: "disposed" }
  >,
  attemptedOptions: CoLocatedEngineOpenOptions,
): CoLocatedEngineOpenOptions | null {
  if (
    state.status === "failed" &&
    state.openOptions.dbName === attemptedOptions.dbName &&
    state.openOptions.scopeKey === attemptedOptions.scopeKey
  ) {
    return state.openOptions;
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

export function isCoLocatedRustEngineRequest(
  data: unknown,
): data is CoLocatedRustEngineRequest {
  if (!isPlainRecord(data)) {
    return false;
  }
  const id = prop(data, "id");
  const method = prop(data, "method");
  if (
    typeof id !== "number" ||
    !Number.isFinite(id) ||
    typeof method !== "string"
  ) {
    return false;
  }
  return hasValidMethodPayload(data, method);
}

/**
 * Returns the numeric `id` when `data` is addressed to a known engine method
 * but failed payload validation, so the worker replies with `{ id, ok: false }`
 * instead of leaving the caller's pending promise unsettled.
 */
export function extractMalformedRequestId(data: unknown): number | null {
  if (!isPlainRecord(data)) {
    return null;
  }
  const id = prop(data, "id");
  const method = prop(data, "method");
  if (
    typeof id === "number" &&
    Number.isFinite(id) &&
    typeof method === "string" &&
    KNOWN_ENGINE_METHODS.has(method)
  ) {
    return id;
  }
  return null;
}
