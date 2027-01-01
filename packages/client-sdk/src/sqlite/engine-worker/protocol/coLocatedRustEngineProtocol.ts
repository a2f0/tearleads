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
  KNOWN_ENGINE_METHODS,
} from "./coLocatedRustEngineValidators";
import { isNonEmptyString, isPlainRecord, prop } from "./payloadChecks";

export {
  type ClearableEngineBlobStore,
  type ClosableEngineBlobStore,
  type CoLocatedRustEngineWorkerEvent,
  type CoLocatedRustEngineWorkerState,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  transitionCoLocatedRustEngineWorkerState,
} from "../coLocatedRustEngineWorkerMachine";

import type {
  EngineCommandOf,
  EngineRequestOf,
  EngineResultOf,
} from "./engineMessageTypes";

/** The database itself. */
interface LifecycleFields {
  readonly open: { readonly options: CoLocatedEngineOpenOptions };
  readonly close: unknown;
  readonly delete: {
    /** Optional explicit scope/DB options for deleting an unopened or failed-open database. */
    readonly options?: CoLocatedEngineOpenOptions;
  };
}

interface StoreFields {
  readonly version: unknown;
  readonly migrateSchema: unknown;
  readonly upsertContainer: { readonly params: EngineWasmContainerInput };
  readonly listContainers: { readonly organizationId?: string };
  readonly saveDocument: {
    readonly params: Omit<EngineWasmSaveDocumentInput, "runtimePeerSeed">;
  };
  readonly readDocument: { readonly localId: string };
  readonly listDocuments: { readonly containerId: string };
  readonly searchDocuments: { readonly query: string; readonly limit?: number };
  readonly queryCalendar: {
    readonly startDate: string;
    readonly endDate: string;
  };
  readonly writeBlob: {
    readonly storageKey: string;
    readonly bytes: Uint8Array;
  };
  readonly readBlob: { readonly storageKey: string };
  readonly deleteBlob: { readonly storageKey: string };
  readonly exportBackup: { readonly options: EngineWasmBackupExportOptions };
  readonly inspectBackup: {
    readonly archiveBytes: Uint8Array;
    readonly password?: string;
  };
  readonly restoreBackup: {
    readonly archiveBytes: Uint8Array;
    readonly options?: EngineWasmBackupRestoreOptions;
  };
}

/** Sync, which a host with its own runner handles itself. */
interface SyncControlFields {
  readonly syncStart: {
    readonly config: EngineWasmSyncConfig;
    readonly session?: EngineWasmSyncSessionInput;
    readonly initialCrawl?: boolean;
    /**
     * Whether sync may use the network, as `syncSetOnline` says it later. It counts
     * before the session does. Without it, a new sync is online.
     */
    readonly online?: boolean;
  };
  readonly syncSetSession: { readonly session: EngineWasmSyncSessionInput };
  readonly syncInstallCredentials: {
    readonly credentials: Omit<
      EngineWasmSyncCredentialsInput,
      "runtimePeerSeed"
    >;
  };
  readonly syncNow: {
    readonly parentId?: string;
    readonly containerId?: string;
    readonly resetBackoff?: boolean;
    /** The queued item to retry: sends its refused folder move once more. */
    readonly retryItemId?: string;
  };
  readonly syncStatus: unknown;
  readonly syncLogout: { readonly revokeSession?: boolean };
  readonly syncSetOnline: { readonly online: boolean };
}

export type CoLocatedRustEngineRequest =
  | EngineRequestOf<LifecycleFields>
  | EngineRequestOf<StoreFields>
  | EngineRequestOf<SyncControlFields>
  | CoLocatedRustEngineExtraRequest;

interface CoreResultFields {
  readonly opened: { readonly version: EngineWasmVersionInfo };
  readonly version: { readonly version: EngineWasmVersionInfo };
  readonly migrated: { readonly result: EngineWasmMigrateResult };
  readonly containerUpserted: { readonly id: string };
  readonly containers: {
    readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
  };
  readonly documentSaved: { readonly result: EngineWasmSaveDocumentResult };
  readonly documentRead: { readonly document: EngineWasmReadDocumentResult };
  readonly documents: {
    readonly documents: ReadonlyArray<EngineWasmDocumentSummary>;
  };
  readonly searchResults: { readonly localIds: ReadonlyArray<string> };
  readonly calendarItems: {
    readonly items: ReadonlyArray<EngineWasmCalendarItem>;
  };
  readonly blobWritten: { readonly byteLength: number };
  readonly blobRead: { readonly bytes: Uint8Array | null };
  readonly blobDeleted: unknown;
  readonly backupExported: { readonly result: EngineWasmBackupExportResult };
  readonly backupInspected: { readonly result: EngineWasmBackupInspectResult };
  readonly backupRestored: { readonly result: EngineWasmBackupRestoreResult };
  readonly syncStatus: { readonly status: EngineWasmSyncStatus };
  readonly closed: unknown;
  readonly deleted: unknown;
}

export type CoLocatedRustEngineResultPayload =
  EngineResultOf<CoreResultFields> | CoLocatedRustEngineExtraResultPayload;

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

export type StoreCommand = EngineCommandOf<StoreFields>;
export type SyncControlCommand = EngineCommandOf<SyncControlFields>;
