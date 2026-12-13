import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineQueryCommand } from "../sqlite/engine-worker/coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";

type AsyncSyncExtraCommand = Extract<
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

type AsyncLocalQueryCommand = Exclude<
  CoLocatedRustEngineQueryCommand,
  AsyncSyncExtraCommand
>;

async function dispatchAsyncExtraSyncCommand(
  engine: AsyncEngineHost,
  command: AsyncSyncExtraCommand,
  applyIfOpen: (
    status: Awaited<ReturnType<AsyncEngineHost["syncStep"]>>,
  ) => void,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "syncRequestDocumentSync": {
      await engine.syncRequestDocumentSync(command.localId, command.documentId);
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncRequestAttachmentSync": {
      await engine.syncRequestAttachmentSync(
        command.localId,
        command.documentId,
      );
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncPullDocumentPage": {
      const status = await engine.syncPullDocumentPage(command.frontier);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncFetchPurgeProof": {
      const status = await engine.syncFetchPurgeProof(
        command.documentId,
        command.checkpointManifestHash,
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncQueryContainerProjections": {
      const status = await engine.syncQueryContainerProjections(
        command.containerIds,
        command.includeMetadataDocument,
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncListDocumentAttachments": {
      const status = await engine.syncListDocumentAttachments(
        command.documentId,
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
  }
}

type AsyncIdentityOrQueryCommand = Extract<
  AsyncLocalQueryCommand,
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

type AsyncQueueOrThumbnailCommand = Exclude<
  AsyncLocalQueryCommand,
  AsyncIdentityOrQueryCommand
>;

async function dispatchAsyncIdentityOrQueryCommand(
  engine: AsyncEngineHost,
  command: AsyncIdentityOrQueryCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "bootstrapLocalRootContainer":
      return {
        kind: "localRootBootstrapped",
        result: await engine.bootstrapLocalRootContainer({
          ...(command.containerId !== undefined
            ? { containerId: command.containerId }
            : {}),
          ...(command.organizationId !== undefined
            ? { organizationId: command.organizationId }
            : {}),
        }),
      };
    case "getBoundUserId":
      return {
        kind: "boundUserId",
        userId: await engine.getBoundUserId(
          command.identityTrustDomain,
          command.signingKeyFingerprint,
        ),
      };
    case "setIdentityAccountBinding":
      return {
        binding: await engine.setIdentityAccountBinding(command.input),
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
        organizations: await engine.listLocalOrganizations(
          command.requesterUserId,
        ),
      };
    case "listAllDocuments":
      return {
        kind: "allDocuments",
        result: await engine.listAllDocuments(command.options),
      };
    case "loadDocumentSummary":
      return {
        document: await engine.loadDocumentSummary(
          command.localId,
          command.requireHydrated !== undefined
            ? { requireHydrated: command.requireHydrated }
            : undefined,
        ),
        kind: "documentSummary",
      };
    case "searchDocumentsDetailed":
      return {
        kind: "searchDocumentsDetailed",
        result: await engine.searchDocumentsDetailed(command.options),
      };
    case "queryCalendarDetailed":
      return {
        kind: "calendarDetailed",
        result: await engine.queryCalendarDetailed(command.options),
      };
    case "listCalendarSources":
      return {
        kind: "calendarSources",
        result: await engine.listCalendarSources(command.options),
      };
  }
}

async function dispatchAsyncQueueOrThumbnailCommand(
  engine: AsyncEngineHost,
  command: AsyncQueueOrThumbnailCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "listPendingWrites":
      return {
        kind: "pendingWrites",
        result: await engine.listPendingWrites(
          command.limit !== undefined ? { limit: command.limit } : undefined,
        ),
      };
    case "dismissLocalSyncNotice":
      return {
        kind: "localSyncNoticeDismissed",
        result: await engine.dismissLocalSyncNotice(command.noticeId),
      };
    case "getBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: await engine.getBlobThumbnail(command.storageKey),
      };
    case "recordBlobThumbnail":
      return {
        kind: "blobThumbnail",
        thumbnail: await engine.recordBlobThumbnail({
          mimeType: command.mimeType,
          status: command.status,
          storageKey: command.storageKey,
        }),
      };
    case "deleteBlobThumbnail": {
      const res = await engine.deleteBlobThumbnail(command.storageKey);
      return {
        deleted: res.deleted,
        kind: "blobThumbnailDeleted",
        storageKey: res.storageKey,
      };
    }
    case "listBlobsNeedingThumbnails":
      return {
        kind: "blobsNeedingThumbnails",
        result: await engine.listBlobsNeedingThumbnails({
          ...(command.after !== undefined ? { after: command.after } : {}),
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
        }),
      };
    case "listContactIdentityCandidates":
      return {
        candidates: await engine.listContactIdentityCandidates(command.options),
        kind: "contactIdentityCandidates",
      };
  }
}

async function dispatchAsyncLocalQueryCommand(
  engine: AsyncEngineHost,
  command: AsyncLocalQueryCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "listPendingWrites":
    case "dismissLocalSyncNotice":
    case "getBlobThumbnail":
    case "recordBlobThumbnail":
    case "deleteBlobThumbnail":
    case "listBlobsNeedingThumbnails":
    case "listContactIdentityCandidates":
      return dispatchAsyncQueueOrThumbnailCommand(engine, command);
    default:
      return dispatchAsyncIdentityOrQueryCommand(engine, command);
  }
}

export async function dispatchAsyncQueryOrSyncCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineQueryCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  const applyIfOpen = (
    status: Awaited<ReturnType<AsyncEngineHost["syncStep"]>>,
  ) => {
    if (!isClosed?.()) {
      syncRunner?.applyStatus(status);
    }
  };
  switch (command.method) {
    case "syncRequestDocumentSync":
    case "syncRequestAttachmentSync":
    case "syncPullDocumentPage":
    case "syncFetchPurgeProof":
    case "syncQueryContainerProjections":
    case "syncListDocumentAttachments":
      return dispatchAsyncExtraSyncCommand(engine, command, applyIfOpen);
    default:
      return dispatchAsyncLocalQueryCommand(engine, command);
  }
}
