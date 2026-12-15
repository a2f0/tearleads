import {
  decodeClearDownloadHistory,
  decodeClearRemoteSyncState,
  decodeCompletedDownloads,
} from "./engineDownloadHistoryDecoders";
import { encodeBase64 } from "./engineWasmCodec";
import { decodeBackupRestoreResult, reqBoolean } from "./engineWasmDecoders";
import {
  decodeAbortBackupSession,
  decodeAppendBackupRestoreChunk,
  decodeBeginBackupExport,
  decodeBeginBackupRestore,
  decodeBlobInfoList,
  decodeDiscardRecoveryFolder,
  decodeFinishBackupExport,
  decodeInspectDocumentBlame,
  decodeOrgDeviceDataUsage,
  decodePendingDownloads,
  decodePolicyJournalStatus,
  decodeReadBackupExportChunk,
  decodeRecoveryFolders,
  decodeSetContainerPrimaryDocument,
  decodeTakeRemoteWorkflowResult,
  decodeUnwrapContainerKeks,
} from "./engineWorkflowDecoders";
import type { EngineWorkflowMethods } from "./engineWorkflowTypes";

const MAX_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type BackupStreamMethodKey =
  | "abortBackupSession"
  | "appendBackupRestoreChunk"
  | "beginBackupExport"
  | "beginBackupRestore"
  | "finishBackupExport"
  | "finishBackupRestore"
  | "readBackupExportChunk";

type AsyncWorkflowMethods = {
  readonly [K in keyof EngineWorkflowMethods]: (
    ...args: Parameters<EngineWorkflowMethods[K]>
  ) => Promise<ReturnType<EngineWorkflowMethods[K]>>;
};

function assertStreamChunkBounds(bytes: Uint8Array): void {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STREAM_CHUNK_BYTES) {
    throw new Error(
      `Backup stream chunk byteLength (${bytes.byteLength}) must be in 1..=${MAX_STREAM_CHUNK_BYTES}.`,
    );
  }
}

function createBackupStreamMethods(
  callJson: SyncCallJson,
): Pick<EngineWorkflowMethods, BackupStreamMethodKey> {
  return {
    abortBackupSession(sessionId) {
      return decodeAbortBackupSession(
        callJson("abortBackupSession", { sessionId }),
      );
    },
    appendBackupRestoreChunk(sessionId, bytes, chunkIndex) {
      assertStreamChunkBounds(bytes);
      return decodeAppendBackupRestoreChunk(
        callJson("appendBackupRestoreChunk", {
          dataBase64: encodeBase64(bytes),
          sessionId,
          ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        }),
      );
    },
    beginBackupExport(options) {
      return decodeBeginBackupExport(
        callJson("beginBackupExport", { ...options }),
      );
    },
    beginBackupRestore(options) {
      return decodeBeginBackupRestore(
        callJson("beginBackupRestore", options ? { ...options } : {}),
      );
    },
    finishBackupExport(sessionId) {
      return decodeFinishBackupExport(
        callJson("finishBackupExport", { sessionId }),
      );
    },
    finishBackupRestore(sessionId) {
      return decodeBackupRestoreResult(
        callJson("finishBackupRestore", { sessionId }),
      );
    },
    readBackupExportChunk(sessionId, chunkIndex) {
      return decodeReadBackupExportChunk(
        callJson("readBackupExportChunk", {
          sessionId,
          ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        }),
      );
    },
  };
}

export function createEngineWorkflowMethods(
  callJson: SyncCallJson,
  runtimePeerSeed: string,
): EngineWorkflowMethods {
  return {
    ...createBackupStreamMethods(callJson),
    abandonPolicyJournal(params) {
      const res = callJson("abandonPolicyJournal", { ...params });
      return {
        abandoned: reqBoolean(res, "abandoned", "abandonPolicyJournal"),
      };
    },
    discardRecoveryFolder(containerId, organizationId, expectedRevision) {
      return decodeDiscardRecoveryFolder(
        callJson("discardRecoveryFolder", {
          containerId,
          expectedRevision,
          organizationId,
        }),
      );
    },
    discardUnreadablePolicyJournal(params) {
      const res = callJson("discardUnreadablePolicyJournal", { ...params });
      return {
        discarded: reqBoolean(
          res,
          "discarded",
          "discardUnreadablePolicyJournal",
        ),
      };
    },
    getPolicyJournalStatus(scope, signingPublicKeyBase64) {
      return decodePolicyJournalStatus(
        callJson("getPolicyJournalStatus", { scope, signingPublicKeyBase64 }),
      );
    },
    inspectDocumentBlame(params) {
      return decodeInspectDocumentBlame(
        callJson("inspectDocumentBlame", { ...params }),
      );
    },
    listBlobInfo(input) {
      return decodeBlobInfoList(
        callJson("listBlobInfo", input ? { ...input } : {}),
      );
    },
    clearDownloadHistory() {
      return decodeClearDownloadHistory(callJson("clearDownloadHistory", {}));
    },
    listDownloadHistory() {
      return decodeCompletedDownloads(callJson("listDownloadHistory", {}));
    },
    listPendingDownloads() {
      return decodePendingDownloads(callJson("listPendingDownloads", {}));
    },
    listRecoveryFolders(options) {
      return decodeRecoveryFolders(
        callJson("listRecoveryFolders", options ? { ...options } : {}),
      );
    },
    measureOrgDeviceDataUsage(organizationId) {
      return decodeOrgDeviceDataUsage(
        callJson("measureOrgDeviceDataUsage", { organizationId }),
      );
    },
    clearRemoteSyncState(params) {
      return decodeClearRemoteSyncState(
        callJson("clearRemoteSyncState", { ...params }),
      );
    },
    setContainerPrimaryDocument(params) {
      return decodeSetContainerPrimaryDocument(
        callJson("setContainerPrimaryDocument", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    takeRemoteWorkflowResult(workflowId, claimToken) {
      return decodeTakeRemoteWorkflowResult(
        callJson("takeRemoteWorkflowResult", { claimToken, workflowId }),
      );
    },
    unwrapContainerKeks(params) {
      return decodeUnwrapContainerKeks(
        callJson("unwrapContainerKeks", { ...params }),
      );
    },
  };
}

function createAsyncBackupStreamMethods(
  callJson: AsyncCallJson,
): Pick<AsyncWorkflowMethods, BackupStreamMethodKey> {
  return {
    async abortBackupSession(sessionId) {
      return decodeAbortBackupSession(
        await callJson("abortBackupSession", { sessionId }),
      );
    },
    async appendBackupRestoreChunk(sessionId, bytes, chunkIndex) {
      assertStreamChunkBounds(bytes);
      return decodeAppendBackupRestoreChunk(
        await callJson("appendBackupRestoreChunk", {
          dataBase64: encodeBase64(bytes),
          sessionId,
          ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        }),
      );
    },
    async beginBackupExport(options) {
      return decodeBeginBackupExport(
        await callJson("beginBackupExport", { ...options }),
      );
    },
    async beginBackupRestore(options) {
      return decodeBeginBackupRestore(
        await callJson("beginBackupRestore", options ? { ...options } : {}),
      );
    },
    async finishBackupExport(sessionId) {
      return decodeFinishBackupExport(
        await callJson("finishBackupExport", { sessionId }),
      );
    },
    async finishBackupRestore(sessionId) {
      return decodeBackupRestoreResult(
        await callJson("finishBackupRestore", { sessionId }),
      );
    },
    async readBackupExportChunk(sessionId, chunkIndex) {
      return decodeReadBackupExportChunk(
        await callJson("readBackupExportChunk", {
          sessionId,
          ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        }),
      );
    },
  };
}

export function createAsyncWorkflowMethods(
  callJson: AsyncCallJson,
  runtimePeerSeed: string,
): AsyncWorkflowMethods {
  return {
    ...createAsyncBackupStreamMethods(callJson),
    async abandonPolicyJournal(params) {
      const res = await callJson("abandonPolicyJournal", { ...params });
      return {
        abandoned: reqBoolean(res, "abandoned", "abandonPolicyJournal"),
      };
    },
    async discardRecoveryFolder(containerId, organizationId, expectedRevision) {
      return decodeDiscardRecoveryFolder(
        await callJson("discardRecoveryFolder", {
          containerId,
          expectedRevision,
          organizationId,
        }),
      );
    },
    async discardUnreadablePolicyJournal(params) {
      const res = await callJson("discardUnreadablePolicyJournal", {
        ...params,
      });
      return {
        discarded: reqBoolean(
          res,
          "discarded",
          "discardUnreadablePolicyJournal",
        ),
      };
    },
    async getPolicyJournalStatus(scope, signingPublicKeyBase64) {
      return decodePolicyJournalStatus(
        await callJson("getPolicyJournalStatus", {
          scope,
          signingPublicKeyBase64,
        }),
      );
    },
    async inspectDocumentBlame(params) {
      return decodeInspectDocumentBlame(
        await callJson("inspectDocumentBlame", { ...params }),
      );
    },
    async listBlobInfo(input) {
      return decodeBlobInfoList(
        await callJson("listBlobInfo", input ? { ...input } : {}),
      );
    },
    async clearDownloadHistory() {
      return decodeClearDownloadHistory(
        await callJson("clearDownloadHistory", {}),
      );
    },
    async listDownloadHistory() {
      return decodeCompletedDownloads(
        await callJson("listDownloadHistory", {}),
      );
    },
    async listPendingDownloads() {
      return decodePendingDownloads(await callJson("listPendingDownloads", {}));
    },
    async listRecoveryFolders(options) {
      return decodeRecoveryFolders(
        await callJson("listRecoveryFolders", options ? { ...options } : {}),
      );
    },
    async measureOrgDeviceDataUsage(organizationId) {
      return decodeOrgDeviceDataUsage(
        await callJson("measureOrgDeviceDataUsage", { organizationId }),
      );
    },
    async clearRemoteSyncState(params) {
      return decodeClearRemoteSyncState(
        await callJson("clearRemoteSyncState", { ...params }),
      );
    },
    async setContainerPrimaryDocument(params) {
      return decodeSetContainerPrimaryDocument(
        await callJson("setContainerPrimaryDocument", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async takeRemoteWorkflowResult(workflowId, claimToken) {
      return decodeTakeRemoteWorkflowResult(
        await callJson("takeRemoteWorkflowResult", { claimToken, workflowId }),
      );
    },
    async unwrapContainerKeks(params) {
      return decodeUnwrapContainerKeks(
        await callJson("unwrapContainerKeks", { ...params }),
      );
    },
  };
}
