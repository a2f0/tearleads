import type {
  EngineDomainMethods,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineQueryCommand,
  CoLocatedRustEngineQueryResultPayload,
} from "./coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

export type QueryOrSyncDispatchResult =
  | CoLocatedRustEngineQueryResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type SyncExtraCommand = Extract<
  CoLocatedRustEngineQueryCommand,
  {
    readonly method:
      | "syncRequestDocumentSync"
      | "syncRequestAttachmentSync"
      | "syncPullDocumentPage"
      | "syncFetchPurgeProof"
      | "syncQueryContainerProjections"
      | "syncListDocumentAttachments";
  }
>;

type LocalQueryCommand = Exclude<
  CoLocatedRustEngineQueryCommand,
  SyncExtraCommand
>;

function dispatchExtraSyncCommand(
  engine: EngineWasmSyncMethods,
  request: SyncExtraCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): QueryOrSyncDispatchResult {
  switch (request.method) {
    case "syncRequestDocumentSync": {
      engine.syncRequestDocumentSync(request.localId, request.documentId);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncRequestAttachmentSync": {
      engine.syncRequestAttachmentSync(request.localId, request.documentId);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncPullDocumentPage": {
      const status = engine.syncPullDocumentPage(request.frontier);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncFetchPurgeProof": {
      const status = engine.syncFetchPurgeProof(
        request.documentId,
        request.checkpointManifestHash,
      );
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncQueryContainerProjections": {
      const status = engine.syncQueryContainerProjections(
        request.containerIds,
        request.includeMetadataDocument,
      );
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncListDocumentAttachments": {
      const status = engine.syncListDocumentAttachments(request.documentId);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
  }
}

type IdentityOrQueryCommand = Extract<
  LocalQueryCommand,
  {
    readonly method:
      | "bootstrapLocalRootContainer"
      | "getBoundUserId"
      | "setIdentityAccountBinding"
      | "getDatabaseCharacteristics"
      | "listLocalOrganizations"
      | "listAllDocuments"
      | "loadDocumentSummary"
      | "searchDocumentsDetailed"
      | "queryCalendarDetailed"
      | "listCalendarSources";
  }
>;

type QueueOrThumbnailCommand = Exclude<
  LocalQueryCommand,
  IdentityOrQueryCommand
>;

function dispatchIdentityOrQueryCommand(
  engine: EngineDomainMethods,
  request: IdentityOrQueryCommand,
): QueryOrSyncDispatchResult {
  switch (request.method) {
    case "bootstrapLocalRootContainer":
      return {
        kind: "localRootBootstrapped",
        result: engine.bootstrapLocalRootContainer({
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
        userId: engine.getBoundUserId(
          request.identityTrustDomain,
          request.signingKeyFingerprint,
        ),
      };
    case "setIdentityAccountBinding":
      return {
        binding: engine.setIdentityAccountBinding(request.input),
        kind: "identityAccountBinding",
      };
    case "getDatabaseCharacteristics":
      return {
        characteristics: engine.getDatabaseCharacteristics(),
        kind: "databaseCharacteristics",
      };
    case "listLocalOrganizations":
      return {
        kind: "localOrganizations",
        organizations: engine.listLocalOrganizations(request.requesterUserId),
      };
    case "listAllDocuments":
      return {
        kind: "allDocuments",
        result: engine.listAllDocuments(request.options),
      };
    case "loadDocumentSummary":
      return {
        document: engine.loadDocumentSummary(
          request.localId,
          request.requireHydrated !== undefined
            ? { requireHydrated: request.requireHydrated }
            : undefined,
        ),
        kind: "documentSummary",
      };
    case "searchDocumentsDetailed":
      return {
        kind: "searchDocumentsDetailed",
        result: engine.searchDocumentsDetailed(request.options),
      };
    case "queryCalendarDetailed":
      return {
        kind: "calendarDetailed",
        result: engine.queryCalendarDetailed(request.options),
      };
    case "listCalendarSources":
      return {
        kind: "calendarSources",
        result: engine.listCalendarSources(request.options),
      };
  }
}

function dispatchQueueOrThumbnailCommand(
  engine: EngineDomainMethods,
  request: QueueOrThumbnailCommand,
): QueryOrSyncDispatchResult {
  switch (request.method) {
    case "listPendingWrites":
      return {
        kind: "pendingWrites",
        result: engine.listPendingWrites(
          request.limit !== undefined ? { limit: request.limit } : undefined,
        ),
      };
    case "dismissLocalSyncNotice":
      return {
        kind: "localSyncNoticeDismissed",
        result: engine.dismissLocalSyncNotice(request.noticeId),
      };
    case "getBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: engine.getBlobThumbnail(request.storageKey),
      };
    case "recordBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: engine.recordBlobThumbnail({
          mimeType: request.mimeType,
          status: request.status,
          storageKey: request.storageKey,
        }),
      };
    case "deleteBlobThumbnail": {
      const res = engine.deleteBlobThumbnail(request.storageKey);
      return {
        deleted: res.deleted,
        kind: "blobThumbnailDeleted",
        storageKey: res.storageKey,
      };
    }
    case "listBlobsNeedingThumbnails":
      return {
        kind: "blobsNeedingThumbnails",
        result: engine.listBlobsNeedingThumbnails({
          ...(request.after !== undefined ? { after: request.after } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        }),
      };
    case "listContactIdentityCandidates":
      return {
        candidates: engine.listContactIdentityCandidates(request.options),
        kind: "contactIdentityCandidates",
      };
  }
}

function dispatchLocalQueryCommand(
  engine: EngineDomainMethods,
  request: LocalQueryCommand,
): QueryOrSyncDispatchResult {
  switch (request.method) {
    case "listPendingWrites":
    case "dismissLocalSyncNotice":
    case "getBlobThumbnail":
    case "recordBlobThumbnail":
    case "deleteBlobThumbnail":
    case "listBlobsNeedingThumbnails":
    case "listContactIdentityCandidates":
      return dispatchQueueOrThumbnailCommand(engine, request);
    default:
      return dispatchIdentityOrQueryCommand(engine, request);
  }
}

export function dispatchQueryOrSyncExtraCommand(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: CoLocatedRustEngineQueryCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): QueryOrSyncDispatchResult {
  switch (request.method) {
    case "syncRequestDocumentSync":
    case "syncRequestAttachmentSync":
    case "syncPullDocumentPage":
    case "syncFetchPurgeProof":
    case "syncQueryContainerProjections":
    case "syncListDocumentAttachments":
      return dispatchExtraSyncCommand(engine, request, syncRunner);
    default:
      return dispatchLocalQueryCommand(engine, request);
  }
}
