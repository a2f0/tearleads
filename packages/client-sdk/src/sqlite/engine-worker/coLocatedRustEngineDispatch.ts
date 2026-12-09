import type { EngineWasmHost } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResponse,
  CoLocatedRustEngineResultPayload,
} from "./coLocatedRustEngineProtocol";

export type CoLocatedRustEngineCommandRequest = Exclude<
  CoLocatedRustEngineRequest,
  { readonly method: "open" | "close" | "delete" }
>;

export function describeWorkerError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

export function collectWorkerTransferables(
  response: CoLocatedRustEngineResponse,
): Transferable[] {
  if (!response.ok || response.payload.kind !== "backupExported") {
    return [];
  }
  const { bytes } = response.payload.result;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return [bytes.buffer];
  }
  return [];
}

export function dispatchRustEngineCommand(
  engine: EngineWasmHost,
  request: CoLocatedRustEngineCommandRequest,
): CoLocatedRustEngineResultPayload {
  switch (request.method) {
    case "version":
      return { kind: "version", version: engine.version() };
    case "migrateSchema":
      return { kind: "migrated", result: engine.migrateSchema() };
    case "upsertContainer":
      return {
        id: engine.upsertContainer(request.params).id,
        kind: "containerUpserted",
      };
    case "listContainers":
      return {
        containers: engine.listContainers(request.organizationId),
        kind: "containers",
      };
    case "saveDocument":
      return {
        kind: "documentSaved",
        result: engine.saveDocument(request.params),
      };
    case "readDocument":
      return {
        document: engine.readDocument(request.localId),
        kind: "documentRead",
      };
    case "listDocuments":
      return {
        documents: engine.listDocuments(request.containerId),
        kind: "documents",
      };
    case "searchDocuments":
      return {
        kind: "searchResults",
        localIds: engine.searchDocuments(request.query, request.limit),
      };
    case "queryCalendar":
      return {
        items: engine.queryCalendar(request.startDate, request.endDate),
        kind: "calendarItems",
      };
    case "writeBlob":
      return {
        byteLength: engine.writeBlob(request.storageKey, request.bytes)
          .byteLength,
        kind: "blobWritten",
      };
    case "exportBackup":
      return {
        kind: "backupExported",
        result: engine.exportBackup(request.options),
      };
    case "inspectBackup":
      return {
        kind: "backupInspected",
        result: engine.inspectBackup(request.archiveBytes, request.password),
      };
    case "restoreBackup":
      return {
        kind: "backupRestored",
        result: engine.restoreBackup(request.archiveBytes, request.options),
      };
  }
}
