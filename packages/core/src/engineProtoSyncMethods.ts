import type { EngineDomainMethods } from "./engineCommandTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  createAsyncGroupNameMethods,
  createGroupNameMethods,
  type GroupNameMethodKey,
} from "./engineProtoGroupNameMethods";
import {
  buildClearRemoteSyncStateRequest,
  buildSyncDeliverHttpErrorRequest,
  buildSyncDeliverHttpResponseRequest,
  buildSyncInitRequest,
  buildSyncInstallCredentialsRequest,
  buildSyncPullDocumentPageRequest,
  buildSyncRefreshRootLaneRequest,
  buildSyncSetSessionRequest,
  mapClearRemoteSyncStateResponse,
  requireProtoSyncStatus,
  zeroizeBuffers,
} from "./engineProtoSyncMappers";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type { AsyncifyMethods } from "./transport";

function buildSyncCrawlRequest(
  options?: Parameters<EngineWasmSyncMethods["syncRequestCrawl"]>[0],
) {
  const req: {
    containerId?: string;
    parentId?: string;
    resetBackoff?: boolean;
    retryItemId?: string;
  } = {};
  if (options?.containerId !== undefined) req.containerId = options.containerId;
  if (options?.parentId !== undefined) req.parentId = options.parentId;
  if (options?.resetBackoff !== undefined) {
    req.resetBackoff = options.resetBackoff;
  }
  if (options?.retryItemId !== undefined) req.retryItemId = options.retryItemId;
  return req;
}

type SyncSessionMethodKey =
  | "syncInit"
  | "syncSetSession"
  | "syncInstallCredentials"
  | "syncRequestCrawl"
  | "syncRefreshRootLane"
  | "syncRequestDocumentSync"
  | "syncRequestAttachmentSync"
  | "syncWantGroupNames";

type SyncQueryMethodKey =
  | "syncPullDocumentPage"
  | "syncFetchPurgeProof"
  | "syncListDocumentAttachments"
  | "syncQueryContainerProjections";

type SyncEventMethodKey =
  | "syncSetOnline"
  | "syncStatus"
  | "syncStep"
  | "syncDeliverHttpResponse"
  | "syncDeliverHttpError"
  | "syncOnWsOpen"
  | "syncOnWsFrame"
  | "syncOnWsClose"
  | "syncOnTimer"
  | "syncLogout"
  | "clearRemoteSyncState";

export type EngineProtoSyncMethodKey =
  | SyncSessionMethodKey
  | SyncQueryMethodKey
  | SyncEventMethodKey
  | GroupNameMethodKey;

type AllSyncMethods = EngineDomainMethods & EngineWasmSyncMethods;
type SyncProtoMethods = Pick<AllSyncMethods, EngineProtoSyncMethodKey>;
type AsyncSyncProtoMethods = AsyncifyMethods<SyncProtoMethods>;

function createSyncQueryMethods(
  clients: Pick<EngineProtoClients, "sync">,
): Pick<AllSyncMethods, SyncQueryMethodKey> {
  return {
    syncFetchPurgeProof(documentId, checkpointManifestHash) {
      return requireProtoSyncStatus(
        clients.sync.syncFetchPurgeProof({
          ...(checkpointManifestHash !== undefined
            ? { checkpointManifestHash }
            : {}),
          documentId,
        }).status,
        "SyncFetchPurgeProof",
      );
    },
    syncListDocumentAttachments(documentId) {
      return requireProtoSyncStatus(
        clients.sync.syncListDocumentAttachments({ documentId }).status,
        "SyncListDocumentAttachments",
      );
    },
    syncPullDocumentPage(frontier) {
      return requireProtoSyncStatus(
        clients.sync.syncPullDocumentPage(
          buildSyncPullDocumentPageRequest(frontier),
        ).status,
        "SyncPullDocumentPage",
      );
    },
    syncQueryContainerProjections(
      containerIds,
      includeMetadataDocument,
      bypassCache,
    ) {
      return requireProtoSyncStatus(
        clients.sync.syncQueryContainerProjections({
          bypassCache: bypassCache === true,
          containerIds: [...containerIds],
          includeMetadataDocument: includeMetadataDocument === true,
        }).status,
        "SyncQueryContainerProjections",
      );
    },
  };
}

function createSyncSessionMethods(
  clients: Pick<EngineProtoClients, "sync">,
  runtimePeerSeed: string,
): Pick<AllSyncMethods, SyncSessionMethodKey> {
  return {
    syncInit(config) {
      return requireProtoSyncStatus(
        clients.sync.syncInit(buildSyncInitRequest(config)).status,
        "SyncInit",
      );
    },
    syncInstallCredentials(credentials) {
      const { request, secrets } = buildSyncInstallCredentialsRequest(
        credentials,
        runtimePeerSeed,
      );
      try {
        return requireProtoSyncStatus(
          clients.sync.syncInstallCredentials(request).status,
          "SyncInstallCredentials",
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    syncRefreshRootLane(options) {
      return requireProtoSyncStatus(
        clients.sync.syncRefreshRootLane(
          buildSyncRefreshRootLaneRequest(options),
        ).status,
        "SyncRefreshRootLane",
      );
    },
    syncRequestAttachmentSync(localId, documentId) {
      return requireProtoSyncStatus(
        clients.sync.syncRequestAttachmentSync({ documentId, localId }).status,
        "SyncRequestAttachmentSync",
      );
    },
    syncRequestCrawl(options) {
      return requireProtoSyncStatus(
        clients.sync.syncRequestCrawl(buildSyncCrawlRequest(options)).status,
        "SyncRequestCrawl",
      );
    },
    syncRequestDocumentSync(localId, documentId, ifNeeded) {
      return requireProtoSyncStatus(
        clients.sync.syncRequestDocumentSync({
          documentId,
          ifNeeded: ifNeeded === true,
          localId,
        }).status,
        "SyncRequestDocumentSync",
      );
    },
    syncSetSession(session) {
      return requireProtoSyncStatus(
        clients.sync.syncSetSession(buildSyncSetSessionRequest(session)).status,
        "SyncSetSession",
      );
    },
    syncWantGroupNames(organizationId) {
      return requireProtoSyncStatus(
        clients.sync.syncWantGroupNames({ organizationId }).status,
        "SyncWantGroupNames",
      );
    },
  };
}

function createSyncEventMethods(
  clients: Pick<EngineProtoClients, "sync">,
): Pick<AllSyncMethods, SyncEventMethodKey> {
  return {
    clearRemoteSyncState(params) {
      return mapClearRemoteSyncStateResponse(
        clients.sync.clearRemoteSyncState(
          buildClearRemoteSyncStateRequest(params),
        ),
      );
    },
    syncDeliverHttpError(...failure) {
      return requireProtoSyncStatus(
        clients.sync.syncDeliverHttpError(
          buildSyncDeliverHttpErrorRequest(...failure),
        ).status,
        "SyncDeliverHttpError",
      );
    },
    syncDeliverHttpResponse(requestId, response) {
      return requireProtoSyncStatus(
        clients.sync.syncDeliverHttpResponse(
          buildSyncDeliverHttpResponseRequest(requestId, response),
        ).status,
        "SyncDeliverHttpResponse",
      );
    },
    syncLogout(options) {
      return requireProtoSyncStatus(
        clients.sync.syncLogout(
          options?.revokeSession !== undefined
            ? { revokeSession: options.revokeSession }
            : {},
        ).status,
        "SyncLogout",
      );
    },
    syncOnTimer(timerId) {
      return requireProtoSyncStatus(
        clients.sync.syncOnTimer({
          timerId: toRequiredBigInt(timerId, "timerId", true),
        }).status,
        "SyncOnTimer",
      );
    },
    syncOnWsClose(code) {
      return requireProtoSyncStatus(
        clients.sync.syncOnWsClose(
          code !== undefined ? { code: toOptionalUint32(code, "code") } : {},
        ).status,
        "SyncOnWsClose",
      );
    },
    syncOnWsFrame(text) {
      return requireProtoSyncStatus(
        clients.sync.syncOnWsFrame({ text }).status,
        "SyncOnWsFrame",
      );
    },
    syncOnWsOpen() {
      return requireProtoSyncStatus(
        clients.sync.syncOnWsOpen({}).status,
        "SyncOnWsOpen",
      );
    },
    syncSetOnline(online) {
      return requireProtoSyncStatus(
        clients.sync.syncSetOnline({ online }).status,
        "SyncSetOnline",
      );
    },
    syncStatus() {
      return requireProtoSyncStatus(
        clients.sync.getSyncStatus({}).status,
        "GetSyncStatus",
      );
    },
    syncStep() {
      return requireProtoSyncStatus(
        clients.sync.syncStep({}).status,
        "SyncStep",
      );
    },
  };
}

export function createSyncProtoMethods(
  clients: Pick<EngineProtoClients, "sync">,
  runtimePeerSeed: string,
): SyncProtoMethods {
  return {
    ...createGroupNameMethods(clients),
    ...createSyncEventMethods(clients),
    ...createSyncQueryMethods(clients),
    ...createSyncSessionMethods(clients, runtimePeerSeed),
  };
}

function createAsyncSyncQueryMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<AllSyncMethods, SyncQueryMethodKey>> {
  return {
    async syncFetchPurgeProof(documentId, checkpointManifestHash) {
      const res = await clients.sync.syncFetchPurgeProof({
        ...(checkpointManifestHash !== undefined
          ? { checkpointManifestHash }
          : {}),
        documentId,
      });
      return requireProtoSyncStatus(res.status, "SyncFetchPurgeProof");
    },
    async syncListDocumentAttachments(documentId) {
      const res = await clients.sync.syncListDocumentAttachments({
        documentId,
      });
      return requireProtoSyncStatus(res.status, "SyncListDocumentAttachments");
    },
    async syncPullDocumentPage(frontier) {
      const res = await clients.sync.syncPullDocumentPage(
        buildSyncPullDocumentPageRequest(frontier),
      );
      return requireProtoSyncStatus(res.status, "SyncPullDocumentPage");
    },
    async syncQueryContainerProjections(
      containerIds,
      includeMetadataDocument,
      bypassCache,
    ) {
      const res = await clients.sync.syncQueryContainerProjections({
        bypassCache: bypassCache === true,
        containerIds: [...containerIds],
        includeMetadataDocument: includeMetadataDocument === true,
      });
      return requireProtoSyncStatus(
        res.status,
        "SyncQueryContainerProjections",
      );
    },
  };
}

function createAsyncSyncSessionMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): AsyncifyMethods<Pick<AllSyncMethods, SyncSessionMethodKey>> {
  return {
    async syncInit(config) {
      const res = await clients.sync.syncInit(buildSyncInitRequest(config));
      return requireProtoSyncStatus(res.status, "SyncInit");
    },
    async syncInstallCredentials(credentials) {
      const { request, secrets } = buildSyncInstallCredentialsRequest(
        credentials,
        runtimePeerSeed,
      );
      try {
        const res = await clients.sync.syncInstallCredentials(request);
        return requireProtoSyncStatus(res.status, "SyncInstallCredentials");
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    async syncRefreshRootLane(options) {
      const res = await clients.sync.syncRefreshRootLane(
        buildSyncRefreshRootLaneRequest(options),
      );
      return requireProtoSyncStatus(res.status, "SyncRefreshRootLane");
    },
    async syncRequestAttachmentSync(localId, documentId) {
      const res = await clients.sync.syncRequestAttachmentSync({
        documentId,
        localId,
      });
      return requireProtoSyncStatus(res.status, "SyncRequestAttachmentSync");
    },
    async syncRequestCrawl(options) {
      const res = await clients.sync.syncRequestCrawl(
        buildSyncCrawlRequest(options),
      );
      return requireProtoSyncStatus(res.status, "SyncRequestCrawl");
    },
    async syncRequestDocumentSync(localId, documentId, ifNeeded) {
      const res = await clients.sync.syncRequestDocumentSync({
        documentId,
        ifNeeded: ifNeeded === true,
        localId,
      });
      return requireProtoSyncStatus(res.status, "SyncRequestDocumentSync");
    },
    async syncSetSession(session) {
      const res = await clients.sync.syncSetSession(
        buildSyncSetSessionRequest(session),
      );
      return requireProtoSyncStatus(res.status, "SyncSetSession");
    },
    async syncWantGroupNames(organizationId) {
      const res = await clients.sync.syncWantGroupNames({ organizationId });
      return requireProtoSyncStatus(res.status, "SyncWantGroupNames");
    },
  };
}

function createAsyncSyncEventMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<AllSyncMethods, SyncEventMethodKey>> {
  return {
    async clearRemoteSyncState(params) {
      return mapClearRemoteSyncStateResponse(
        await clients.sync.clearRemoteSyncState(
          buildClearRemoteSyncStateRequest(params),
        ),
      );
    },
    async syncDeliverHttpError(...failure) {
      const res = await clients.sync.syncDeliverHttpError(
        buildSyncDeliverHttpErrorRequest(...failure),
      );
      return requireProtoSyncStatus(res.status, "SyncDeliverHttpError");
    },
    async syncDeliverHttpResponse(requestId, response) {
      const res = await clients.sync.syncDeliverHttpResponse(
        buildSyncDeliverHttpResponseRequest(requestId, response),
      );
      return requireProtoSyncStatus(res.status, "SyncDeliverHttpResponse");
    },
    async syncLogout(options) {
      const res = await clients.sync.syncLogout(
        options?.revokeSession !== undefined
          ? { revokeSession: options.revokeSession }
          : {},
      );
      return requireProtoSyncStatus(res.status, "SyncLogout");
    },
    async syncOnTimer(timerId) {
      const res = await clients.sync.syncOnTimer({
        timerId: toRequiredBigInt(timerId, "timerId", true),
      });
      return requireProtoSyncStatus(res.status, "SyncOnTimer");
    },
    async syncOnWsClose(code) {
      const res = await clients.sync.syncOnWsClose(
        code !== undefined ? { code: toOptionalUint32(code, "code") } : {},
      );
      return requireProtoSyncStatus(res.status, "SyncOnWsClose");
    },
    async syncOnWsFrame(text) {
      const res = await clients.sync.syncOnWsFrame({ text });
      return requireProtoSyncStatus(res.status, "SyncOnWsFrame");
    },
    async syncOnWsOpen() {
      const res = await clients.sync.syncOnWsOpen({});
      return requireProtoSyncStatus(res.status, "SyncOnWsOpen");
    },
    async syncSetOnline(online) {
      const res = await clients.sync.syncSetOnline({ online });
      return requireProtoSyncStatus(res.status, "SyncSetOnline");
    },
    async syncStatus() {
      const res = await clients.sync.getSyncStatus({});
      return requireProtoSyncStatus(res.status, "GetSyncStatus");
    },
    async syncStep() {
      const res = await clients.sync.syncStep({});
      return requireProtoSyncStatus(res.status, "SyncStep");
    },
  };
}

export function createAsyncSyncProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): AsyncSyncProtoMethods {
  return {
    ...createAsyncGroupNameMethods(clients),
    ...createAsyncSyncEventMethods(clients),
    ...createAsyncSyncQueryMethods(clients),
    ...createAsyncSyncSessionMethods(clients, runtimePeerSeed),
  };
}
