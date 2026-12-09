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
      readonly params: EngineWasmSaveDocumentInput;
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
  | { readonly id: number; readonly method: "delete" };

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
  | { readonly status: "closed" }
  | {
      readonly status: "open";
      readonly db: CoLocatedSqliteDatabase;
      readonly engine: EngineWasmHost;
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly ownedBlobs: ClearableEngineBlobStore | null;
      readonly scopeKey: string;
    }
  | {
      readonly status: "failed";
      readonly openOptions: CoLocatedEngineOpenOptions;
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
      readonly scopeKey: string;
    }
  | {
      readonly type: "ENGINE_FAILED";
      readonly openOptions: CoLocatedEngineOpenOptions;
      readonly reason: string;
      readonly scopeKey: string;
    }
  | { readonly type: "CLOSED" }
  | { readonly type: "DISPOSED" };

export const INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE: CoLocatedRustEngineWorkerState =
  { status: "closed" };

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
        scopeKey: event.scopeKey,
        status: "open",
      };
    case "ENGINE_FAILED":
      return {
        openOptions: event.openOptions,
        reason: event.reason,
        scopeKey: event.scopeKey,
        status: "failed",
      };
    case "CLOSED":
      return { status: "closed" };
    case "DISPOSED":
      return { status: "disposed" };
  }
}

const MAX_WORKER_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_SAVE_DOC_TEXT_CHARS = 32 * 1024 * 1024;

const KNOWN_ENGINE_METHODS = new Set<string>([
  "open",
  "version",
  "migrateSchema",
  "upsertContainer",
  "listContainers",
  "saveDocument",
  "readDocument",
  "listDocuments",
  "searchDocuments",
  "queryCalendar",
  "writeBlob",
  "exportBackup",
  "inspectBackup",
  "restoreBackup",
  "close",
  "delete",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isBoundedBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array && value.byteLength <= MAX_WORKER_PAYLOAD_BYTES
  );
}

function isValidBackupExportOptions(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const password = prop(value, "password");
  const allowUnencrypted = prop(value, "allowUnencrypted");
  const kdf = prop(value, "kdfIterations");
  const validAuth =
    password !== undefined
      ? isNonEmptyString(password) && allowUnencrypted !== true
      : allowUnencrypted === true;
  const validKdf =
    kdf === undefined ||
    (typeof kdf === "number" &&
      Number.isInteger(kdf) &&
      kdf > 0 &&
      kdf <= 0xffffffff);
  return (
    validAuth &&
    validKdf &&
    isOptionalBoolean(allowUnencrypted) &&
    isOptionalBoolean(prop(value, "includeBlobs")) &&
    isOptionalNonEmptyString(prop(value, "signingFingerprint")) &&
    isOptionalNonEmptyString(prop(value, "userAgent"))
  );
}

function isValidBackupRestoreOptions(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isOptionalNonEmptyString(prop(value, "password")) &&
    isOptionalNonEmptyString(prop(value, "trustDomain"))
  );
}

function isValidOpenOptions(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const persistence = prop(value, "persistence");
  const validPersistence =
    persistence === undefined ||
    persistence === "memory" ||
    persistence === "opfs-sahpool";
  return (
    isNonEmptyString(prop(value, "dbName")) &&
    isNonEmptyString(prop(value, "scopeKey")) &&
    isNonEmptyString(prop(value, "key")) &&
    isNonEmptyString(prop(value, "cipher")) &&
    validPersistence
  );
}

function isValidContainerParams(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonEmptyString(prop(value, "id")) &&
    isNonEmptyString(prop(value, "organizationId"))
  );
}

function isValidSaveDocRow(row: unknown): boolean {
  return (
    isPlainRecord(row) &&
    isNonEmptyString(prop(row, "id")) &&
    isPlainRecord(prop(row, "fields"))
  );
}

function isValidSaveDocAttachment(att: unknown): boolean {
  if (!isPlainRecord(att)) {
    return false;
  }
  const byteLength = prop(att, "byteLength");
  return (
    isNonEmptyString(prop(att, "slotId")) &&
    isNonEmptyString(prop(att, "name")) &&
    isNonEmptyString(prop(att, "contentSha256")) &&
    typeof byteLength === "number" &&
    Number.isInteger(byteLength) &&
    byteLength >= 0
  );
}

function isValidSaveDocParams(value: unknown): boolean {
  if (!isPlainRecord(value) || !isNonEmptyString(prop(value, "localId"))) {
    return false;
  }
  const text = prop(value, "text");
  if (
    text !== undefined &&
    (typeof text !== "string" || text.length > MAX_SAVE_DOC_TEXT_CHARS)
  ) {
    return false;
  }
  const fields = prop(value, "fields");
  if (fields !== undefined && !isPlainRecord(fields)) {
    return false;
  }
  const rows = prop(value, "rows");
  if (
    rows !== undefined &&
    (!Array.isArray(rows) || !rows.every(isValidSaveDocRow))
  ) {
    return false;
  }
  const attachments = prop(value, "attachments");
  if (
    attachments !== undefined &&
    (!Array.isArray(attachments) ||
      !attachments.every(isValidSaveDocAttachment))
  ) {
    return false;
  }
  return true;
}

function isOptionalPositiveInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value > 0)
  );
}

function hasValidMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  switch (method) {
    case "open":
      return isValidOpenOptions(prop(obj, "options"));
    case "version":
    case "migrateSchema":
    case "close":
    case "delete":
      return true;
    case "upsertContainer":
      return isValidContainerParams(prop(obj, "params"));
    case "listContainers":
      return isOptionalNonEmptyString(prop(obj, "organizationId"));
    case "saveDocument":
      return isValidSaveDocParams(prop(obj, "params"));
    case "readDocument":
      return isNonEmptyString(prop(obj, "localId"));
    case "listDocuments":
      return isNonEmptyString(prop(obj, "containerId"));
    case "searchDocuments":
      return (
        typeof prop(obj, "query") === "string" &&
        isOptionalPositiveInt(prop(obj, "limit"))
      );
    case "queryCalendar":
      return (
        isNonEmptyString(prop(obj, "startDate")) &&
        isNonEmptyString(prop(obj, "endDate"))
      );
    case "writeBlob":
      return (
        isNonEmptyString(prop(obj, "storageKey")) &&
        isBoundedBytes(prop(obj, "bytes"))
      );
    case "exportBackup":
      return isValidBackupExportOptions(prop(obj, "options"));
    case "inspectBackup":
      return (
        isBoundedBytes(prop(obj, "archiveBytes")) &&
        isOptionalNonEmptyString(prop(obj, "password"))
      );
    case "restoreBackup":
      return (
        isBoundedBytes(prop(obj, "archiveBytes")) &&
        isValidBackupRestoreOptions(prop(obj, "options"))
      );
    default:
      return false;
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
