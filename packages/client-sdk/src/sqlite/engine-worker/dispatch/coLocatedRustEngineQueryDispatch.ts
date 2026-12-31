import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineQueryCommand,
  CoLocatedRustEngineQueryResultPayload,
} from "../protocol/coLocatedRustEngineQueryProtocol";
import type { DispatchEngineHost } from "./coLocatedRustDispatchSync";

type ApplySyncStatus = (status: EngineWasmSyncStatus) => void;

export type QueryOrSyncDispatchResult =
  | CoLocatedRustEngineQueryResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type SyncExtraCommand = Extract<
  CoLocatedRustEngineQueryCommand,
  {
    readonly method:
      | "syncRequestDocumentSync"
      | "syncRequestAttachmentSync"
      | "syncWantGroupNames";
  }
>;

type LocalQueryCommand = Exclude<
  CoLocatedRustEngineQueryCommand,
  SyncExtraCommand
>;

type IdentityOrQueryCommand = Extract<
  LocalQueryCommand,
  {
    readonly method:
      | "bootstrapLocalRootContainer"
      | "getBoundUserId"
      | "getOrganizationRoot"
      | "setIdentityAccountBinding"
      | "getDatabaseCharacteristics"
      | "listLocalOrganizations"
      | "loadDocumentSummary"
      | "findDocumentSummary"
      | "searchDocumentsDetailed"
      | "queryCalendarDetailed"
      | "listCalendarSources";
  }
>;

type DocumentListCommand = Extract<
  LocalQueryCommand,
  {
    readonly method:
      | "digestDocumentFolders"
      | "digestDocuments"
      | "listAllDocuments"
      | "listDocumentFinalVoidUpdateIds"
      | "listItemWindow";
  }
>;

type QueueOrThumbnailCommand = Exclude<
  LocalQueryCommand,
  DocumentListCommand | IdentityOrQueryCommand
>;

async function dispatchIdentityOrQuery(
  engine: DispatchEngineHost,
  request: IdentityOrQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "bootstrapLocalRootContainer":
      return {
        kind: "localRootBootstrapped",
        result: await engine.bootstrapLocalRootContainer({
          ...(request.containerId !== undefined
            ? { containerId: request.containerId }
            : {}),
          ...(request.organizationId !== undefined
            ? { organizationId: request.organizationId }
            : {}),
        }),
      };
    case "getBoundUserId":
      return {
        kind: "boundUserId",
        userId: await engine.getBoundUserId(
          request.identityTrustDomain,
          request.signingKeyFingerprint,
        ),
      };
    case "getOrganizationRoot":
      return {
        kind: "organizationRoot",
        root: await engine.getOrganizationRoot(request.input),
      };
    case "setIdentityAccountBinding":
      return {
        binding: await engine.setIdentityAccountBinding(request.input),
        kind: "identityAccountBinding",
      };
    case "getDatabaseCharacteristics":
      return {
        characteristics: await engine.getDatabaseCharacteristics(),
        kind: "databaseCharacteristics",
      };
    case "listLocalOrganizations":
      return {
        kind: "localOrganizations",
        organizations: await engine.listLocalOrganizations(),
      };
    case "loadDocumentSummary":
      return {
        document: await engine.loadDocumentSummary(
          request.localId,
          request.requireHydrated !== undefined
            ? { requireHydrated: request.requireHydrated }
            : undefined,
        ),
        kind: "documentSummary",
      };
    case "findDocumentSummary":
      return {
        document: await engine.findDocumentSummary(
          request.documentId,
          request.options,
        ),
        kind: "documentSummary",
      };
    case "searchDocumentsDetailed":
      return {
        kind: "searchDocumentsDetailed",
        result: await engine.searchDocumentsDetailed(request.options),
      };
    case "queryCalendarDetailed":
      return {
        kind: "calendarDetailed",
        result: await engine.queryCalendarDetailed(request.options),
      };
    case "listCalendarSources":
      return {
        kind: "calendarSources",
        result: await engine.listCalendarSources(request.options),
      };
  }
}

async function dispatchDocumentList(
  engine: DispatchEngineHost,
  request: DocumentListCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listAllDocuments":
      return {
        kind: "allDocuments",
        result: await engine.listAllDocuments(request.options),
      };
    case "listItemWindow":
      return {
        kind: "itemWindow",
        result: await engine.listItemWindow(request.input),
      };
    case "digestDocuments":
      return {
        kind: "documentDigests",
        shards: await engine.digestDocuments(request.options),
      };
    case "digestDocumentFolders":
      return {
        folders: await engine.digestDocumentFolders(),
        kind: "documentFolderDigests",
      };
    case "listDocumentFinalVoidUpdateIds":
      return {
        kind: "documentFinalVoidUpdateIds",
        updateIds: await engine.listDocumentFinalVoidUpdateIds(
          request.documentId,
        ),
      };
  }
}

async function dispatchQueueOrThumbnail(
  engine: DispatchEngineHost,
  request: QueueOrThumbnailCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
      return {
        kind: "pendingWrites",
        result: await engine.listPendingWrites({
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.withLeavers !== undefined
            ? { withLeavers: request.withLeavers }
            : {}),
        }),
      };
    case "loadDocumentSyncState":
      return {
        kind: "documentSyncState",
        state: await engine.loadDocumentSyncState(request.localId),
      };
    case "confirmHeldPlace":
      return {
        kind: "heldPlaceConfirmed",
        result: await engine.confirmHeldPlace(request.input),
      };
    case "dismissLocalSyncNotice":
      return {
        kind: "localSyncNoticeDismissed",
        result: await engine.dismissLocalSyncNotice(request.noticeId),
      };
    case "getBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: await engine.getBlobThumbnail(request.storageKey),
      };
    case "recordBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: await engine.recordBlobThumbnail({
          mimeType: request.mimeType,
          ...(request.rendererVersion !== undefined
            ? { rendererVersion: request.rendererVersion }
            : {}),
          status: request.status,
          storageKey: request.storageKey,
        }),
      };
    case "deleteBlobThumbnail": {
      const res = await engine.deleteBlobThumbnail(request.storageKey);
      return {
        deleted: res.deleted,
        kind: "blobThumbnailDeleted",
        storageKey: res.storageKey,
      };
    }
    case "clearBlobThumbnails": {
      const res = await engine.clearBlobThumbnails();
      return {
        clearedCount: res.clearedCount,
        kind: "blobThumbnailsCleared",
      };
    }
    case "listBlobsNeedingThumbnails":
      return {
        kind: "blobsNeedingThumbnails",
        result: await engine.listBlobsNeedingThumbnails({
          ...(request.after !== undefined ? { after: request.after } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.rendererVersion !== undefined
            ? { rendererVersion: request.rendererVersion }
            : {}),
        }),
      };
    case "listContactIdentityCandidates":
      return {
        candidates: await engine.listContactIdentityCandidates(request.options),
        kind: "contactIdentityCandidates",
      };
  }
}

async function dispatchLocalQuery(
  engine: DispatchEngineHost,
  request: LocalQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
    case "loadDocumentSyncState":
    case "confirmHeldPlace":
    case "dismissLocalSyncNotice":
    case "getBlobThumbnail":
    case "recordBlobThumbnail":
    case "deleteBlobThumbnail":
    case "clearBlobThumbnails":
    case "listBlobsNeedingThumbnails":
    case "listContactIdentityCandidates":
      return dispatchQueueOrThumbnail(engine, request);
    case "digestDocuments":
    case "digestDocumentFolders":
    case "listAllDocuments":
    case "listDocumentFinalVoidUpdateIds":
    case "listItemWindow":
      return dispatchDocumentList(engine, request);
    default:
      return dispatchIdentityOrQuery(engine, request);
  }
}

async function dispatchExtraSyncCommand(
  engine: DispatchEngineHost,
  request: SyncExtraCommand,
  applyStatus: ApplySyncStatus,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "syncRequestDocumentSync":
      await engine.syncRequestDocumentSync(
        request.localId,
        request.documentId,
        request.ifNeeded,
      );
      break;
    case "syncRequestAttachmentSync":
      await engine.syncRequestAttachmentSync(
        request.localId,
        request.documentId,
      );
      break;
    case "syncWantGroupNames":
      await engine.syncWantGroupNames(request.organizationId);
      break;
  }
  const status = await engine.syncStep();
  applyStatus(status);
  return { kind: "syncStatus", status };
}

export async function dispatchAsyncQueryOrSyncExtraShared(
  engine: DispatchEngineHost,
  request: CoLocatedRustEngineQueryCommand,
  applyStatus: ApplySyncStatus,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "syncRequestDocumentSync":
    case "syncRequestAttachmentSync":
    case "syncWantGroupNames":
      return dispatchExtraSyncCommand(engine, request, applyStatus);
    default:
      return dispatchLocalQuery(engine, request);
  }
}
