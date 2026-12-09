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
  EngineWasmHost,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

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
      readonly options?: EngineWasmBackupExportOptions;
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
      readonly scopeKey: string;
    }
  | { readonly status: "disposed" };

export type CoLocatedRustEngineWorkerEvent =
  | {
      readonly type: "OPENED";
      readonly db: CoLocatedSqliteDatabase;
      readonly engine: EngineWasmHost;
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
      return {
        db: event.db,
        engine: event.engine,
        scopeKey: event.scopeKey,
        status: "open",
      };
    case "CLOSED":
      return { status: "closed" };
    case "DISPOSED":
      return { status: "disposed" };
  }
}

const VALID_METHODS = new Set<string>([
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

export function isCoLocatedRustEngineRequest(
  data: unknown,
): data is CoLocatedRustEngineRequest {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const id: unknown = Reflect.get(data, "id");
  const method: unknown = Reflect.get(data, "method");
  return (
    typeof id === "number" &&
    typeof method === "string" &&
    VALID_METHODS.has(method)
  );
}
