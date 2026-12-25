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
      | "syncWantGroupNames"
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
      | "getOrganizationRoot"
      | "setIdentityAccountBinding"
      | "getDatabaseCharacteristics"
      | "listLocalOrganizations"
      | "listAllDocuments"
      | "loadDocumentSummary"
      | "findDocumentSummary"
      | "searchDocumentsDetailed"
      | "queryCalendarDetailed"
      | "listCalendarSources";
  }
>;

type DocumentDigestCommand = Extract<
  LocalQueryCommand,
  {
    readonly method:
      | "digestDocumentFolders"
      | "digestDocuments"
      | "listDocumentFinalVoidUpdateIds";
  }
>;

type QueueOrThumbnailCommand = Exclude<
  LocalQueryCommand,
  DocumentDigestCommand | IdentityOrQueryCommand
>;

type QueryAndSyncMethods = EngineQueryMethods & EngineWasmSyncMethods;
type DispatchMode = "sync" | "async";
type ModeValue<M extends DispatchMode, T> = M extends "async" ? Promise<T> : T;
type EngineForMode<M extends DispatchMode> = {
  readonly [K in keyof QueryAndSyncMethods]: (
    ...args: Parameters<QueryAndSyncMethods[K]>
  ) => ModeValue<M, ReturnType<QueryAndSyncMethods[K]>>;
};
type ModeChain<M extends DispatchMode> = <A, B>(
  val: ModeValue<M, A>,
  next: (resolved: A) => ModeValue<M, B>,
) => ModeValue<M, B>;
type QueryFinisher<M extends DispatchMode> = <T>(
  val: ModeValue<M, T>,
  wrap: (resolved: T) => QueryOrSyncDispatchResult,
) => ModeValue<M, QueryOrSyncDispatchResult>;

const finishSync: QueryFinisher<"sync"> = (value, wrap) => wrap(value);
const finishAsync: QueryFinisher<"async"> = async (value, wrap) =>
  wrap(await value);
const chainSync: ModeChain<"sync"> = (value, next) => next(value);
const chainAsync: ModeChain<"async"> = async (value, next) => next(await value);

function dispatchIdentityOrQuery<M extends DispatchMode>(
  engine: EngineForMode<M>,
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
    case "getOrganizationRoot":
      return finish(engine.getOrganizationRoot(request.input), (root) => ({
        kind: "organizationRoot",
        root,
      }));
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
    case "findDocumentSummary":
      return finish(
        engine.findDocumentSummary(request.documentId, request.options),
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

function dispatchDocumentDigest<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: DocumentDigestCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "digestDocuments":
      return finish(engine.digestDocuments(request.options), (shards) => ({
        kind: "documentDigests",
        shards,
      }));
    case "digestDocumentFolders":
      return finish(engine.digestDocumentFolders(), (folders) => ({
        folders,
        kind: "documentFolderDigests",
      }));
    case "listDocumentFinalVoidUpdateIds":
      return finish(
        engine.listDocumentFinalVoidUpdateIds(request.documentId),
        (updateIds) => ({ kind: "documentFinalVoidUpdateIds", updateIds }),
      );
  }
}

function dispatchQueueOrThumbnail<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: QueueOrThumbnailCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
      return finish(
        engine.listPendingWrites({
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.withLeavers !== undefined
            ? { withLeavers: request.withLeavers }
            : {}),
        }),
        (result) => ({ kind: "pendingWrites", result }),
      );
    case "confirmHeldPlace":
      return finish(engine.confirmHeldPlace(request.input), (result) => ({
        kind: "heldPlaceConfirmed",
        result,
      }));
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
          ...(request.rendererVersion !== undefined
            ? { rendererVersion: request.rendererVersion }
            : {}),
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
    case "clearBlobThumbnails":
      return finish(engine.clearBlobThumbnails(), (res) => ({
        clearedCount: res.clearedCount,
        kind: "blobThumbnailsCleared",
      }));
    case "listBlobsNeedingThumbnails":
      return finish(
        engine.listBlobsNeedingThumbnails({
          ...(request.after !== undefined ? { after: request.after } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.rendererVersion !== undefined
            ? { rendererVersion: request.rendererVersion }
            : {}),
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
  engine: EngineForMode<M>,
  request: LocalQueryCommand,
  finish: QueryFinisher<M>,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "listPendingWrites":
    case "confirmHeldPlace":
    case "dismissLocalSyncNotice":
    case "getBlobThumbnail":
    case "recordBlobThumbnail":
    case "deleteBlobThumbnail":
    case "clearBlobThumbnails":
    case "listBlobsNeedingThumbnails":
    case "listContactIdentityCandidates":
      return dispatchQueueOrThumbnail(engine, request, finish);
    case "digestDocuments":
    case "digestDocumentFolders":
    case "listDocumentFinalVoidUpdateIds":
      return dispatchDocumentDigest(engine, request, finish);
    default:
      return dispatchIdentityOrQuery(engine, request, finish);
  }
}

function dispatchExtraSyncCommand<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: SyncExtraCommand,
  chain: ModeChain<M>,
  finish: QueryFinisher<M>,
  applyStatus: ApplySyncStatus,
): ModeValue<M, QueryOrSyncDispatchResult> {
  const wrapStatus = (
    status: EngineWasmSyncStatus,
  ): QueryOrSyncDispatchResult => {
    applyStatus(status);
    return { kind: "syncStatus", status };
  };
  switch (request.method) {
    case "syncRequestDocumentSync":
      return finish(
        chain(
          engine.syncRequestDocumentSync(
            request.localId,
            request.documentId,
            request.ifNeeded,
          ),
          () => engine.syncStep(),
        ),
        wrapStatus,
      );
    case "syncRequestAttachmentSync":
      return finish(
        chain(
          engine.syncRequestAttachmentSync(request.localId, request.documentId),
          () => engine.syncStep(),
        ),
        wrapStatus,
      );
    case "syncWantGroupNames":
      return finish(
        chain(engine.syncWantGroupNames(request.organizationId), () =>
          engine.syncStep(),
        ),
        wrapStatus,
      );
    case "syncPullDocumentPage":
      return finish(engine.syncPullDocumentPage(request.frontier), wrapStatus);
    case "syncFetchPurgeProof":
      return finish(
        engine.syncFetchPurgeProof(
          request.documentId,
          request.checkpointManifestHash,
        ),
        wrapStatus,
      );
    case "syncQueryContainerProjections":
      return finish(
        engine.syncQueryContainerProjections(
          request.containerIds,
          request.includeMetadataDocument,
        ),
        wrapStatus,
      );
    case "syncListDocumentAttachments":
      return finish(
        engine.syncListDocumentAttachments(request.documentId),
        wrapStatus,
      );
  }
}

function dispatchQueryOrSyncShared<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: CoLocatedRustEngineQueryCommand,
  chain: ModeChain<M>,
  finish: QueryFinisher<M>,
  applyStatus: ApplySyncStatus,
): ModeValue<M, QueryOrSyncDispatchResult> {
  switch (request.method) {
    case "syncRequestDocumentSync":
    case "syncRequestAttachmentSync":
    case "syncWantGroupNames":
    case "syncPullDocumentPage":
    case "syncFetchPurgeProof":
    case "syncQueryContainerProjections":
    case "syncListDocumentAttachments":
      return dispatchExtraSyncCommand(
        engine,
        request,
        chain,
        finish,
        applyStatus,
      );
    default:
      return dispatchLocalQuery(engine, request, finish);
  }
}

export function dispatchQueryOrSyncExtraCommand(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: CoLocatedRustEngineQueryCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): QueryOrSyncDispatchResult {
  return dispatchQueryOrSyncShared<"sync">(
    engine,
    request,
    chainSync,
    finishSync,
    (status) => syncRunner?.applyStatus(status),
  );
}

export function dispatchAsyncQueryOrSyncExtraShared(
  engine: AsyncEngineHost,
  request: CoLocatedRustEngineQueryCommand,
  applyStatus: ApplySyncStatus,
): Promise<QueryOrSyncDispatchResult> {
  return dispatchQueryOrSyncShared<"async">(
    engine,
    request,
    chainAsync,
    finishAsync,
    applyStatus,
  );
}
