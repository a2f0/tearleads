import type {
  AsyncEngineHost,
  EngineDomainMethods,
  EngineQueryMethods,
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

type SyncEngine = EngineDomainMethods & EngineWasmSyncMethods;
type DispatchMode = "sync" | "async";
type ModeValue<M extends DispatchMode, T> = M extends "async" ? Promise<T> : T;
type QueryEngineForMode<M extends DispatchMode> = {
  readonly [K in keyof EngineQueryMethods]: (
    ...args: Parameters<EngineQueryMethods[K]>
  ) => ModeValue<M, ReturnType<EngineQueryMethods[K]>>;
};
type QueryFinisher<M extends DispatchMode> = <T>(
  val: ModeValue<M, T>,
  wrap: (resolved: T) => QueryOrSyncDispatchResult,
) => ModeValue<M, QueryOrSyncDispatchResult>;

const finishSync: QueryFinisher<"sync"> = (value, wrap) => wrap(value);

const finishAsync: QueryFinisher<"async"> = async (value, wrap) =>
  wrap(await value);

function dispatchIdentityOrQuery<M extends DispatchMode>(
  engine: QueryEngineForMode<M>,
  request: IdentityOrQueryCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "bootstrapLocalRootContainer":
      return finish(
        engine.bootstrapLocalRootContainer({
          ...(request.containerId !== undefined
            ? { containerId: request.containerId }
            : {}),
          ...(request.organizationId !== undefined
            ? { organizationId: request.organizationId }
            : {}),
        }),
        (result) => ({ kind: "localRootBootstrapped", result }),
      );
    case "getBoundUserId":
      return finish(
        engine.getBoundUserId(
          request.identityTrustDomain,
          request.signingKeyFingerprint,
        ),
        (userId) => ({ kind: "boundUserId", userId }),
      );
    case "setIdentityAccountBinding":
      return finish(
        engine.setIdentityAccountBinding(request.input),
        (binding) => ({
          binding,
          kind: "identityAccountBinding",
        }),
      );
    case "getDatabaseCharacteristics":
      return finish(engine.getDatabaseCharacteristics(), (characteristics) => ({
        characteristics,
        kind: "databaseCharacteristics",
      }));
    case "listLocalOrganizations":
      return finish(
        engine.listLocalOrganizations(request.requesterUserId),
        (organizations) => ({ kind: "localOrganizations", organizations }),
      );
    case "listAllDocuments":
      return finish(engine.listAllDocuments(request.options), (result) => ({
        kind: "allDocuments",
        result,
      }));
    case "loadDocumentSummary":
      return finish(
        engine.loadDocumentSummary(
          request.localId,
          request.requireHydrated !== undefined
            ? { requireHydrated: request.requireHydrated }
            : undefined,
        ),
        (document) => ({ document, kind: "documentSummary" }),
      );
    case "searchDocumentsDetailed":
      return finish(
        engine.searchDocumentsDetailed(request.options),
        (result) => ({ kind: "searchDocumentsDetailed", result }),
      );
    case "queryCalendarDetailed":
      return finish(
        engine.queryCalendarDetailed(request.options),
        (result) => ({
          kind: "calendarDetailed",
          result,
        }),
      );
    case "listCalendarSources":
      return finish(engine.listCalendarSources(request.options), (result) => ({
        kind: "calendarSources",
        result,
      }));
  }
}

function dispatchQueueOrThumbnail<M extends DispatchMode>(
  engine: QueryEngineForMode<M>,
  request: QueueOrThumbnailCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
      return finish(
        engine.listPendingWrites(
          request.limit !== undefined ? { limit: request.limit } : undefined,
        ),
        (result) => ({ kind: "pendingWrites", result }),
      );
    case "dismissLocalSyncNotice":
      return finish(
        engine.dismissLocalSyncNotice(request.noticeId),
        (result) => ({
          kind: "localSyncNoticeDismissed",
          result,
        }),
      );
    case "getBlobThumbnail":
      return finish(
        engine.getBlobThumbnail(request.storageKey),
        (thumbnail) => ({
          kind: "blobThumbnail",
          thumbnail,
        }),
      );
    case "recordBlobThumbnail":
      return finish(
        engine.recordBlobThumbnail({
          mimeType: request.mimeType,
          status: request.status,
          storageKey: request.storageKey,
        }),
        (thumbnail) => ({ kind: "blobThumbnail", thumbnail }),
      );
    case "deleteBlobThumbnail":
      return finish(engine.deleteBlobThumbnail(request.storageKey), (res) => ({
        deleted: res.deleted,
        kind: "blobThumbnailDeleted",
        storageKey: res.storageKey,
      }));
    case "listBlobsNeedingThumbnails":
      return finish(
        engine.listBlobsNeedingThumbnails({
          ...(request.after !== undefined ? { after: request.after } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        }),
        (result) => ({ kind: "blobsNeedingThumbnails", result }),
      );
    case "listContactIdentityCandidates":
      return finish(
        engine.listContactIdentityCandidates(request.options),
        (candidates) => ({ candidates, kind: "contactIdentityCandidates" }),
      );
  }
}

function dispatchLocalQuery<M extends DispatchMode>(
  engine: QueryEngineForMode<M>,
  request: LocalQueryCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
    case "dismissLocalSyncNotice":
    case "getBlobThumbnail":
    case "recordBlobThumbnail":
    case "deleteBlobThumbnail":
    case "listBlobsNeedingThumbnails":
    case "listContactIdentityCandidates":
      return dispatchQueueOrThumbnail(engine, request, finish);
    default:
      return dispatchIdentityOrQuery(engine, request, finish);
  }
}

function dispatchExtraSyncCommand(
  engine: EngineWasmSyncMethods,
  request: SyncExtraCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): QueryOrSyncDispatchResult {
  const status = (() => {
    switch (request.method) {
      case "syncRequestDocumentSync":
        engine.syncRequestDocumentSync(request.localId, request.documentId);
        return engine.syncStep();
      case "syncRequestAttachmentSync":
        engine.syncRequestAttachmentSync(request.localId, request.documentId);
        return engine.syncStep();
      case "syncPullDocumentPage":
        return engine.syncPullDocumentPage(request.frontier);
      case "syncFetchPurgeProof":
        return engine.syncFetchPurgeProof(
          request.documentId,
          request.checkpointManifestHash,
        );
      case "syncQueryContainerProjections":
        return engine.syncQueryContainerProjections(
          request.containerIds,
          request.includeMetadataDocument,
        );
      case "syncListDocumentAttachments":
        return engine.syncListDocumentAttachments(request.documentId);
    }
  })();
  syncRunner?.applyStatus(status);
  return { kind: "syncStatus", status };
}

export function dispatchQueryOrSyncExtraCommand(
  engine: SyncEngine,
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
      return dispatchLocalQuery(engine, request, finishSync);
  }
}

export function dispatchAsyncLocalQueryShared(
  engine: AsyncEngineHost,
  request: LocalQueryCommand,
): Promise<QueryOrSyncDispatchResult> {
  return dispatchLocalQuery(engine, request, finishAsync);
}
