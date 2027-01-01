import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import type { SyncStatus } from "../generated/tearleads/engine/v1/sync_types_pb";
import type { AsyncifyMethods } from "../transport";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  bindAsyncProtoMethods,
  bindSyncProtoMethods,
  createServiceRpcBinder,
  type ProtoMethodBindings,
} from "./engineProtoRpc";
import {
  attachRetainedLoroVisibleLifetimes,
  buildClearRemoteSyncStateRequest,
  buildSyncDeliverHttpErrorRequest,
  buildSyncDeliverHttpResponseRequest,
  buildSyncInitRequest,
  buildSyncInstallCredentialsRequest,
  buildSyncRefreshRootLaneRequest,
  buildSyncSetSessionRequest,
  mapClearRemoteSyncStateResponse,
  requireProtoSyncStatus,
} from "./engineProtoSyncMappers";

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
  SyncSessionMethodKey | SyncEventMethodKey;

type AllSyncMethods = EngineDomainMethods & EngineWasmSyncMethods;
type SyncProtoMethods = Pick<AllSyncMethods, EngineProtoSyncMethodKey>;
type AsyncSyncProtoMethods = AsyncifyMethods<SyncProtoMethods>;

type SyncBinder = ReturnType<typeof createServiceRpcBinder<"sync">>;

function syncStatusMapper(method: string) {
  return (res: { readonly status?: SyncStatus | undefined }) =>
    requireProtoSyncStatus(res.status, method);
}

function createSyncSessionBindings(sync: SyncBinder, runtimePeerSeed: string) {
  return sync.bind<Pick<AllSyncMethods, SyncSessionMethodKey>>()({
    syncInit: [
      buildSyncInitRequest,
      (res, [config]) =>
        attachRetainedLoroVisibleLifetimes(
          requireProtoSyncStatus(res.status, "SyncInit"),
          config,
          res.retainedLoroVisibleLifetimes,
        ),
    ],
    syncInstallCredentials: sync.secretRpc(
      "syncInstallCredentials",
      (credentials) =>
        buildSyncInstallCredentialsRequest(credentials, runtimePeerSeed),
      syncStatusMapper("SyncInstallCredentials"),
    ),
    syncRefreshRootLane: [
      buildSyncRefreshRootLaneRequest,
      syncStatusMapper("SyncRefreshRootLane"),
    ],
    syncRequestAttachmentSync: [
      (localId, documentId) => ({ documentId, localId }),
      syncStatusMapper("SyncRequestAttachmentSync"),
    ],
    syncRequestCrawl: [
      buildSyncCrawlRequest,
      syncStatusMapper("SyncRequestCrawl"),
    ],
    syncRequestDocumentSync: [
      (localId, documentId, ifNeeded) => ({
        documentId,
        ifNeeded: ifNeeded === true,
        localId,
      }),
      syncStatusMapper("SyncRequestDocumentSync"),
    ],
    syncSetSession: [
      buildSyncSetSessionRequest,
      syncStatusMapper("SyncSetSession"),
    ],
    syncWantGroupNames: [
      (organizationId) => ({ organizationId }),
      syncStatusMapper("SyncWantGroupNames"),
    ],
  });
}

function createSyncEventBindings(sync: SyncBinder) {
  return sync.bind<Pick<AllSyncMethods, SyncEventMethodKey>>()({
    clearRemoteSyncState: [
      buildClearRemoteSyncStateRequest,
      mapClearRemoteSyncStateResponse,
    ],
    syncDeliverHttpError: [
      buildSyncDeliverHttpErrorRequest,
      syncStatusMapper("SyncDeliverHttpError"),
    ],
    syncDeliverHttpResponse: [
      buildSyncDeliverHttpResponseRequest,
      syncStatusMapper("SyncDeliverHttpResponse"),
    ],
    syncLogout: [
      (options) =>
        options?.revokeSession !== undefined
          ? { revokeSession: options.revokeSession }
          : {},
      syncStatusMapper("SyncLogout"),
    ],
    syncOnTimer: [
      (timerId) => ({ timerId: toRequiredBigInt(timerId, "timerId", true) }),
      syncStatusMapper("SyncOnTimer"),
    ],
    syncOnWsClose: [
      (code) =>
        code !== undefined ? { code: toOptionalUint32(code, "code") } : {},
      syncStatusMapper("SyncOnWsClose"),
    ],
    syncOnWsFrame: [(text) => ({ text }), syncStatusMapper("SyncOnWsFrame")],
    syncOnWsOpen: [() => ({}), syncStatusMapper("SyncOnWsOpen")],
    syncSetOnline: [
      (online) => ({ online }),
      syncStatusMapper("SyncSetOnline"),
    ],
    syncStatus: sync.rpc(
      "getSyncStatus",
      () => ({}),
      syncStatusMapper("GetSyncStatus"),
    ),
    syncStep: [() => ({}), syncStatusMapper("SyncStep")],
  });
}

export function createSyncProtoBindings(
  runtimePeerSeed: string,
): ProtoMethodBindings<SyncProtoMethods, "sync"> {
  const sync = createServiceRpcBinder("sync");
  return {
    ...createSyncEventBindings(sync),
    ...createSyncSessionBindings(sync, runtimePeerSeed),
  };
}

export function createSyncProtoMethods(
  clients: Pick<EngineProtoClients, "sync">,
  runtimePeerSeed: string,
): SyncProtoMethods {
  return bindSyncProtoMethods(
    clients,
    createSyncProtoBindings(runtimePeerSeed),
  );
}

export function createAsyncSyncProtoMethods(
  clients: Pick<AsyncEngineProtoClients, "sync">,
  runtimePeerSeed: string,
): AsyncSyncProtoMethods {
  return bindAsyncProtoMethods(
    clients,
    createSyncProtoBindings(runtimePeerSeed),
  );
}
