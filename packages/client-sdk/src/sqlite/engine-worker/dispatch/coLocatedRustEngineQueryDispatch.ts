import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineQueryCommand,
  CoLocatedRustEngineQueryResultPayload,
  DocumentListCommand,
  IdentityQueryCommand,
  QueueAndThumbnailCommand,
} from "../protocol/coLocatedRustEngineQueryProtocol";
import type { DispatchEngineHost } from "./coLocatedRustDispatchSync";
import { answer, pickDefined } from "./commandAnswers";

type ApplySyncStatus = (status: EngineWasmSyncStatus) => void;

export type QueryOrSyncDispatchResult =
  | CoLocatedRustEngineQueryResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

// Each of these runs its own group of queries and hands the rest to the one
// above it, so that the compiler sees every query run.
async function dispatchIdentityOrQuery(
  engine: DispatchEngineHost,
  request: IdentityQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "bootstrapLocalRootContainer":
      return answer(
        "localRootBootstrapped",
        await engine.bootstrapLocalRootContainer(
          pickDefined(request, "containerId", "organizationId"),
        ),
      );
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
      return answer(
        "searchDocumentsDetailed",
        await engine.searchDocumentsDetailed(request.options),
      );
    case "queryCalendarDetailed":
      return answer(
        "calendarDetailed",
        await engine.queryCalendarDetailed(request.options),
      );
    case "listCalendarSources":
      return answer(
        "calendarSources",
        await engine.listCalendarSources(request.options),
      );
  }
}

async function dispatchDocumentList(
  engine: DispatchEngineHost,
  request: DocumentListCommand | IdentityQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listAllDocuments":
      return answer(
        "allDocuments",
        await engine.listAllDocuments(request.options),
      );
    case "listItemWindow":
      return answer("itemWindow", await engine.listItemWindow(request.input));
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
    default:
      return dispatchIdentityOrQuery(engine, request);
  }
}

async function dispatchLocalQuery(
  engine: DispatchEngineHost,
  request:
    | QueueAndThumbnailCommand
    | DocumentListCommand
    | IdentityQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
      return answer(
        "pendingWrites",
        await engine.listPendingWrites(
          pickDefined(request, "limit", "withLeavers"),
        ),
      );
    case "loadDocumentSyncState":
      return {
        kind: "documentSyncState",
        state: await engine.loadDocumentSyncState(request.localId),
      };
    case "confirmHeldPlace":
      return answer(
        "heldPlaceConfirmed",
        await engine.confirmHeldPlace(request.input),
      );
    case "dismissLocalSyncNotice":
      return answer(
        "localSyncNoticeDismissed",
        await engine.dismissLocalSyncNotice(request.noticeId),
      );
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
          ...pickDefined(request, "rendererVersion"),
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
      return answer(
        "blobsNeedingThumbnails",
        await engine.listBlobsNeedingThumbnails(
          pickDefined(request, "after", "limit", "rendererVersion"),
        ),
      );
    case "listContactIdentityCandidates":
      return {
        candidates: await engine.listContactIdentityCandidates(request.options),
        kind: "contactIdentityCandidates",
      };
    default:
      return dispatchDocumentList(engine, request);
  }
}

export async function dispatchAsyncQueryOrSyncExtraShared(
  engine: DispatchEngineHost,
  request: CoLocatedRustEngineQueryCommand,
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
    default:
      return dispatchLocalQuery(engine, request);
  }
  const status = await engine.syncStep();
  applyStatus(status);
  return { kind: "syncStatus", status };
}
