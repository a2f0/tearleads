import type {
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmSyncConfig,
  EngineWasmSyncCredentialsInput,
  EngineWasmSyncSessionInput,
  EngineWasmSyncStatus,
  EngineWasmVersionInfo,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import {
  type EngineHttpMetricEvent,
  isEngineHttpMetricEvent,
} from "../sync/coLocatedRustSyncHttp";
import type {
  CoLocatedRustEngineExtraRequest,
  CoLocatedRustEngineExtraResultPayload,
} from "./coLocatedRustEngineExtraProtocol";
import {
  hasValidMethodPayload,
  isPlainRecord,
  KNOWN_ENGINE_METHODS,
  prop,
} from "./coLocatedRustEngineValidators";
import { isNonEmptyString } from "./coLocatedRustWorkerValidators";

export {
  type ClearableEngineBlobStore,
  type ClosableEngineBlobStore,
  type CoLocatedRustEngineWorkerEvent,
  type CoLocatedRustEngineWorkerState,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  transitionCoLocatedRustEngineWorkerState,
} from "../coLocatedRustEngineWorkerMachine";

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
      readonly method: "deleteBlob";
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
  | {
      readonly id: number;
      readonly method: "syncStart";
      readonly config: EngineWasmSyncConfig;
      readonly session?: EngineWasmSyncSessionInput;
      readonly initialCrawl?: boolean;
      /**
       * Whether sync may use the network, as `syncSetOnline` says it later. It counts
       * before the session does. Without it, a new sync is online.
       */
      readonly online?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "syncSetSession";
      readonly session: EngineWasmSyncSessionInput;
    }
  | {
      readonly id: number;
      readonly method: "syncInstallCredentials";
      readonly credentials: Omit<
        EngineWasmSyncCredentialsInput,
        "runtimePeerSeed"
      >;
    }
  | {
      readonly id: number;
      readonly method: "syncNow";
      readonly parentId?: string;
      readonly containerId?: string;
      readonly resetBackoff?: boolean;
      /** The queued item to retry: sends its refused folder move once more. */
      readonly retryItemId?: string;
    }
  | { readonly id: number; readonly method: "syncStatus" }
  | {
      readonly id: number;
      readonly method: "syncLogout";
      readonly revokeSession?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "syncSetOnline";
      readonly online: boolean;
    }
  | CoLocatedRustEngineExtraRequest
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
  | { readonly kind: "blobDeleted" }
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
  | {
      readonly kind: "syncStatus";
      readonly status: EngineWasmSyncStatus;
    }
  | CoLocatedRustEngineExtraResultPayload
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

export type CoLocatedRustEnginePushEvent =
  | {
      readonly event: "httpMetric";
      readonly metric: EngineHttpMetricEvent;
    }
  | {
      readonly event: "invalidateSlices";
      readonly sliceKeys: ReadonlyArray<string>;
    }
  | {
      readonly event: "paymentRequired";
      readonly organizationId: string;
    }
  | {
      readonly event: "syncStatus";
      readonly status: EngineWasmSyncStatus;
    }
  | {
      readonly event: "syncError";
      readonly message: string;
    }
  | {
      readonly event: "engineTrapped";
      readonly message: string;
    }
  | {
      readonly event: "syncTrace";
      readonly message: string;
    };

export type CoLocatedRustEngineWorkerMessage =
  CoLocatedRustEngineResponse | CoLocatedRustEnginePushEvent;

export function isCoLocatedRustEnginePushEvent(
  data: unknown,
): data is CoLocatedRustEnginePushEvent {
  if (!isPlainRecord(data)) {
    return false;
  }
  const event = prop(data, "event");
  if (event === "httpMetric") {
    return isEngineHttpMetricEvent(prop(data, "metric"));
  }
  if (event === "invalidateSlices") {
    const sliceKeys = prop(data, "sliceKeys");
    return (
      Array.isArray(sliceKeys) &&
      sliceKeys.every((entry) => typeof entry === "string")
    );
  }
  if (event === "paymentRequired") {
    return isNonEmptyString(prop(data, "organizationId"));
  }
  if (event === "syncStatus") {
    return isPlainRecord(prop(data, "status"));
  }
  if (
    event === "engineTrapped" ||
    event === "syncError" ||
    event === "syncTrace"
  ) {
    return typeof prop(data, "message") === "string";
  }
  return false;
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
