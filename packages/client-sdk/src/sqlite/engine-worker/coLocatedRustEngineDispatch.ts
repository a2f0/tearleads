import type {
  EngineWasmBlobStore,
  EngineWasmHost,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResponse,
  CoLocatedRustEngineResultPayload,
  CoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import type { CoLocatedEngineOpenOptions } from "./protocol";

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

function collectWorkerTransferables(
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

export function postWorkerResponseSafely(
  postMessage: (
    message: CoLocatedRustEngineResponse,
    transfer?: Transferable[],
  ) => void,
  response: CoLocatedRustEngineResponse,
): void {
  try {
    const transfer = collectWorkerTransferables(response);
    if (transfer.length > 0) {
      postMessage(response, transfer);
    } else {
      postMessage(response);
    }
  } catch (postError: unknown) {
    try {
      postMessage({
        error: describeWorkerError(postError),
        id: response.id,
        ok: false,
      });
    } catch {
      // Scope is unreachable; avoid surfacing an unhandled rejection.
    }
  }
}

function isClearableStaticStore(
  blobs: unknown,
): blobs is EngineWasmBlobStore & { clear(): void } {
  return (
    blobs !== undefined &&
    typeof blobs === "object" &&
    blobs !== null &&
    "clear" in blobs &&
    typeof Reflect.get(blobs, "clear") === "function"
  );
}

export function validateWorkerOpenPolicy(params: {
  readonly openOptions: CoLocatedEngineOpenOptions;
  readonly blobs: unknown;
  readonly deleteBlobs: unknown;
  readonly runtimePeerSeed: string | undefined;
  readonly workerState: CoLocatedRustEngineWorkerState;
}): void {
  if (params.openOptions.persistence !== "memory") {
    if (params.blobs === undefined) {
      throw new Error(
        'Persistent opens require an explicit persistent blobs store or factory (omit blobs only with persistence: "memory").',
      );
    }
    if (
      params.deleteBlobs === undefined &&
      !isClearableStaticStore(params.blobs)
    ) {
      throw new Error(
        "Persistent opens with external blobs require a deleteBlobs hook (or a clearable static store) so delete can purge blobs.",
      );
    }
    if (!params.runtimePeerSeed) {
      throw new Error(
        'Persistent opens require an explicit runtimePeerSeed from getRuntimePeerSeed (omit only with persistence: "memory").',
      );
    }
  }
  const pinnedScope =
    params.workerState.status !== "disposed"
      ? params.workerState.pinnedStaticScopeKey
      : null;
  if (
    params.blobs !== undefined &&
    typeof params.blobs !== "function" &&
    pinnedScope !== null &&
    pinnedScope !== params.openOptions.scopeKey
  ) {
    throw new Error(
      "A static EngineWasmBlobStore instance cannot be shared across different scopeKeys; pass a blobs factory function instead.",
    );
  }
}

export function resolveDeleteTargetOptions(
  previous: CoLocatedRustEngineWorkerState,
  explicitOptions?: CoLocatedEngineOpenOptions,
): CoLocatedEngineOpenOptions {
  if (
    previous.status === "open" &&
    explicitOptions !== undefined &&
    (previous.openOptions.dbName !== explicitOptions.dbName ||
      previous.openOptions.scopeKey !== explicitOptions.scopeKey)
  ) {
    throw new Error(
      "Cannot delete a different database while another database is open; close the active database first.",
    );
  }
  const target =
    explicitOptions ??
    (previous.status === "open" || previous.status === "failed"
      ? previous.openOptions
      : previous.status === "closed"
        ? previous.lastOpenOptions
        : null);
  if (target === null) {
    throw new Error(
      "No open or previously closed database scope to delete; pass explicit options to delete an unopened database.",
    );
  }
  return target;
}

export function buildDeletedTransition(params: {
  readonly previous: CoLocatedRustEngineWorkerState;
  readonly targetOptions: CoLocatedEngineOpenOptions;
  readonly blobs: unknown;
  readonly pinnedStaticScopeKey: string | null;
  readonly purgedExternal: boolean;
}): {
  readonly type: "DELETED";
  readonly unpinStaticScope: boolean;
  readonly clearLastOpenOptions: boolean;
} {
  const isStaticStore =
    params.blobs !== undefined && typeof params.blobs !== "function";
  const unpinStaticScope =
    !isStaticStore ||
    (params.purgedExternal &&
      params.pinnedStaticScopeKey === params.targetOptions.scopeKey);
  const prevLast =
    params.previous.status === "open" || params.previous.status === "failed"
      ? params.previous.openOptions
      : params.previous.status === "closed"
        ? params.previous.lastOpenOptions
        : null;
  const clearLastOpenOptions =
    prevLast === null ||
    (prevLast.dbName === params.targetOptions.dbName &&
      prevLast.scopeKey === params.targetOptions.scopeKey);
  return { clearLastOpenOptions, type: "DELETED", unpinStaticScope };
}

export async function purgeExternalBlobStore(params: {
  readonly blobs:
    | EngineWasmBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<EngineWasmBlobStore> | EngineWasmBlobStore)
    | undefined;
  readonly deleteBlobs:
    | ((scopeKey: string) => Promise<void> | void)
    | undefined;
  readonly pinnedStaticScopeKey: string | null;
  readonly scopeKey: string;
}): Promise<boolean> {
  if (params.deleteBlobs) {
    await params.deleteBlobs(params.scopeKey);
    return true;
  }
  if (
    params.pinnedStaticScopeKey === params.scopeKey &&
    isClearableStaticStore(params.blobs)
  ) {
    params.blobs.clear();
    return true;
  }
  return false;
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
