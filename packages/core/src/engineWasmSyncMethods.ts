import { encodeBase64 } from "./engineWasmCodec";
import { assertBoundedSyncHttpBody } from "./engineWasmState";
import { decodeSyncStatus } from "./engineWasmSyncDecoders";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";

export type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

function createRemoteWorkflowSyncMethods(callJson: SyncCallJson) {
  return {
    remoteAuthWorkflow: (
      input: Parameters<EngineWasmSyncMethods["remoteAuthWorkflow"]>[0],
    ) => decodeSyncStatus(callJson("remoteAuthWorkflow", { ...input })),
    remoteContainerMutation: (
      input: Parameters<EngineWasmSyncMethods["remoteContainerMutation"]>[0],
    ) => decodeSyncStatus(callJson("remoteContainerMutation", { ...input })),
    remoteOrgWorkflow: (
      input: Parameters<EngineWasmSyncMethods["remoteOrgWorkflow"]>[0],
    ) => decodeSyncStatus(callJson("remoteOrgWorkflow", { ...input })),
    remoteRootAdmin: (
      input: Parameters<EngineWasmSyncMethods["remoteRootAdmin"]>[0],
    ) => decodeSyncStatus(callJson("remoteRootAdmin", { ...input })),
  };
}

function createSyncQueryMethods(callJson: SyncCallJson) {
  return {
    syncFetchPurgeProof(documentId: string, checkpointManifestHash?: string) {
      return decodeSyncStatus(
        callJson("syncFetchPurgeProof", {
          documentId,
          ...(checkpointManifestHash !== undefined
            ? { checkpointManifestHash }
            : {}),
        }),
      );
    },
    syncListDocumentAttachments(documentId: string) {
      return decodeSyncStatus(
        callJson("syncListDocumentAttachments", { documentId }),
      );
    },
    syncPullDocumentPage(
      frontier: Parameters<EngineWasmSyncMethods["syncPullDocumentPage"]>[0],
    ) {
      return decodeSyncStatus(
        callJson("syncPullDocumentPage", { ...frontier }),
      );
    },
    syncQueryContainerProjections(
      containerIds: ReadonlyArray<string>,
      includeMetadataDocument?: boolean,
      bypassCache?: boolean,
    ) {
      return decodeSyncStatus(
        callJson("syncQueryContainerProjections", {
          containerIds: [...containerIds],
          ...(includeMetadataDocument !== undefined
            ? { includeMetadataDocument }
            : {}),
          ...(bypassCache !== undefined ? { bypassCache } : {}),
        }),
      );
    },
  };
}

export function createEngineWasmSyncMethods(
  callJson: SyncCallJson,
  runtimePeerSeed?: string,
): EngineWasmSyncMethods {
  return {
    ...createRemoteWorkflowSyncMethods(callJson),
    ...createSyncQueryMethods(callJson),
    syncDeliverHttpError(requestId, message) {
      return decodeSyncStatus(
        callJson("syncDeliverHttpError", { message, requestId }),
      );
    },
    syncDeliverHttpResponse(requestId, response) {
      assertBoundedSyncHttpBody(response.body);
      return decodeSyncStatus(
        callJson("syncDeliverHttpResponse", {
          bodyBase64: encodeBase64(response.body),
          headers: response.headers,
          requestId,
          status: response.status,
        }),
      );
    },
    syncInit(config) {
      return decodeSyncStatus(callJson("syncInit", { ...config }));
    },
    syncInstallCredentials(credentials) {
      const effectivePeerSeed = credentials.runtimePeerSeed ?? runtimePeerSeed;
      return decodeSyncStatus(
        callJson("syncInstallCredentials", {
          ...credentials,
          ...(effectivePeerSeed !== undefined
            ? { runtimePeerSeed: effectivePeerSeed }
            : {}),
        }),
      );
    },
    syncLogout(options) {
      return decodeSyncStatus(
        callJson(
          "syncLogout",
          options?.revokeSession !== undefined
            ? { revokeSession: options.revokeSession }
            : {},
        ),
      );
    },
    syncSetOnline(online) {
      return decodeSyncStatus(callJson("syncSetOnline", { online }));
    },
    syncOnTimer(timerId) {
      return decodeSyncStatus(callJson("syncOnTimer", { timerId }));
    },
    syncOnWsClose(code) {
      return decodeSyncStatus(
        callJson("syncOnWsClose", code !== undefined ? { code } : {}),
      );
    },
    syncOnWsFrame(text) {
      return decodeSyncStatus(callJson("syncOnWsFrame", { text }));
    },
    syncOnWsOpen() {
      return decodeSyncStatus(callJson("syncOnWsOpen", {}));
    },
    syncRefreshRootLane(options) {
      return decodeSyncStatus(
        callJson("syncRefreshRootLane", options ? { ...options } : {}),
      );
    },
    syncRequestAttachmentSync(localId, documentId) {
      return decodeSyncStatus(
        callJson("syncRequestAttachmentSync", { documentId, localId }),
      );
    },
    syncRequestCrawl(options) {
      return decodeSyncStatus(
        callJson("syncRequestCrawl", options ? { ...options } : {}),
      );
    },
    syncRequestDocumentSync(localId, documentId, ifNeeded) {
      return decodeSyncStatus(
        callJson("syncRequestDocumentSync", {
          documentId,
          ...(ifNeeded !== undefined ? { ifNeeded } : {}),
          localId,
        }),
      );
    },
    syncSetSession(session) {
      return decodeSyncStatus(callJson("syncSetSession", { ...session }));
    },
    syncStatus() {
      return decodeSyncStatus(callJson("syncStatus", {}));
    },
    syncStep() {
      return decodeSyncStatus(callJson("syncStep", {}));
    },
  };
}
