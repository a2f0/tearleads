import { encodeBase64 } from "./engineWasmCodec";
import { assertBoundedSyncHttpBody } from "./engineWasmState";
import { decodeSyncStatus } from "./engineWasmSyncDecoders";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";

export type AsyncSyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type AsyncEngineSyncMethods = {
  readonly [K in keyof EngineWasmSyncMethods]: EngineWasmSyncMethods[K] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => Promise<R>
    : EngineWasmSyncMethods[K];
};

function createAsyncRemoteWorkflowMethods(
  callJson: AsyncSyncCallJson,
): Pick<
  AsyncEngineSyncMethods,
  | "remoteAuthWorkflow"
  | "remoteContainerMutation"
  | "remoteOrgWorkflow"
  | "remoteRootAdmin"
> {
  return {
    async remoteAuthWorkflow(input) {
      return decodeSyncStatus(
        await callJson("remoteAuthWorkflow", { ...input }),
      );
    },
    async remoteContainerMutation(input) {
      return decodeSyncStatus(
        await callJson("remoteContainerMutation", { ...input }),
      );
    },
    async remoteOrgWorkflow(input) {
      return decodeSyncStatus(
        await callJson("remoteOrgWorkflow", { ...input }),
      );
    },
    async remoteRootAdmin(input) {
      return decodeSyncStatus(await callJson("remoteRootAdmin", { ...input }));
    },
  };
}

function createAsyncSyncQueryMethods(
  callJson: AsyncSyncCallJson,
): Pick<
  AsyncEngineSyncMethods,
  | "syncFetchPurgeProof"
  | "syncListDocumentAttachments"
  | "syncPullDocumentPage"
  | "syncQueryContainerProjections"
> {
  return {
    async syncFetchPurgeProof(documentId, checkpointManifestHash) {
      return decodeSyncStatus(
        await callJson("syncFetchPurgeProof", {
          documentId,
          ...(checkpointManifestHash !== undefined
            ? { checkpointManifestHash }
            : {}),
        }),
      );
    },
    async syncListDocumentAttachments(documentId) {
      return decodeSyncStatus(
        await callJson("syncListDocumentAttachments", { documentId }),
      );
    },
    async syncPullDocumentPage(frontier) {
      return decodeSyncStatus(
        await callJson("syncPullDocumentPage", { ...frontier }),
      );
    },
    async syncQueryContainerProjections(
      containerIds,
      includeMetadataDocument,
      bypassCache,
    ) {
      return decodeSyncStatus(
        await callJson("syncQueryContainerProjections", {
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

export function createAsyncSyncMethods(
  callJson: AsyncSyncCallJson,
  runtimePeerSeed?: string,
): AsyncEngineSyncMethods {
  return {
    ...createAsyncRemoteWorkflowMethods(callJson),
    ...createAsyncSyncQueryMethods(callJson),
    async syncDeliverHttpError(requestId, message, responseRejected = false) {
      const params = { message, requestId, responseRejected };
      return decodeSyncStatus(await callJson("syncDeliverHttpError", params));
    },
    async syncDeliverHttpResponse(requestId, response) {
      assertBoundedSyncHttpBody(response.body);
      return decodeSyncStatus(
        await callJson("syncDeliverHttpResponse", {
          bodyBase64: encodeBase64(response.body),
          headers: response.headers,
          requestId,
          status: response.status,
        }),
      );
    },
    async syncInit(config) {
      return decodeSyncStatus(await callJson("syncInit", { ...config }));
    },
    async syncInstallCredentials(credentials) {
      const effectivePeerSeed = credentials.runtimePeerSeed ?? runtimePeerSeed;
      return decodeSyncStatus(
        await callJson("syncInstallCredentials", {
          ...credentials,
          ...(effectivePeerSeed !== undefined
            ? { runtimePeerSeed: effectivePeerSeed }
            : {}),
        }),
      );
    },
    async syncLogout(options) {
      return decodeSyncStatus(
        await callJson(
          "syncLogout",
          options?.revokeSession !== undefined
            ? { revokeSession: options.revokeSession }
            : {},
        ),
      );
    },
    async syncSetOnline(online) {
      return decodeSyncStatus(await callJson("syncSetOnline", { online }));
    },
    async syncOnTimer(timerId) {
      return decodeSyncStatus(await callJson("syncOnTimer", { timerId }));
    },
    async syncOnWsClose(code) {
      return decodeSyncStatus(
        await callJson("syncOnWsClose", code !== undefined ? { code } : {}),
      );
    },
    async syncOnWsFrame(text) {
      return decodeSyncStatus(await callJson("syncOnWsFrame", { text }));
    },
    async syncOnWsOpen() {
      return decodeSyncStatus(await callJson("syncOnWsOpen", {}));
    },
    async syncRefreshRootLane(options) {
      return decodeSyncStatus(
        await callJson("syncRefreshRootLane", options ? { ...options } : {}),
      );
    },
    async syncRequestAttachmentSync(localId, documentId) {
      return decodeSyncStatus(
        await callJson("syncRequestAttachmentSync", { documentId, localId }),
      );
    },
    async syncRequestCrawl(options) {
      return decodeSyncStatus(
        await callJson("syncRequestCrawl", options ? { ...options } : {}),
      );
    },
    async syncRequestDocumentSync(localId, documentId, ifNeeded) {
      return decodeSyncStatus(
        await callJson("syncRequestDocumentSync", {
          documentId,
          ...(ifNeeded !== undefined ? { ifNeeded } : {}),
          localId,
        }),
      );
    },
    async syncSetSession(session) {
      return decodeSyncStatus(await callJson("syncSetSession", { ...session }));
    },
    async syncStatus() {
      return decodeSyncStatus(await callJson("syncStatus", {}));
    },
    async syncStep() {
      return decodeSyncStatus(await callJson("syncStep", {}));
    },
  };
}
