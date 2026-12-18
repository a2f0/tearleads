import { createAsyncEngineBillingProtoMethods } from "@tearleads/core/engine-billing";
import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineWorkflowCommand } from "../sqlite/engine-worker/coLocatedRustEngineWorkflowProtocol";
import { dropSignedOutWork } from "../sqlite/engine-worker/coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";
import { kickActiveAsyncSyncAfterWrite } from "./remoteEngineSessionDispatch";

type AsyncBackupStreamCommand = Extract<
  CoLocatedRustEngineWorkflowCommand,
  {
    readonly method:
      | "beginBackupExport"
      | "readBackupExportChunk"
      | "finishBackupExport"
      | "beginBackupRestore"
      | "appendBackupRestoreChunk"
      | "finishBackupRestore"
      | "abortBackupSession";
  }
>;

type AsyncProjectionAndRemoteCommand = Exclude<
  CoLocatedRustEngineWorkflowCommand,
  AsyncBackupStreamCommand
>;

async function dispatchAsyncBackupStreamCommand(
  engine: AsyncEngineHost,
  command: AsyncBackupStreamCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "beginBackupExport":
      return {
        kind: "backupExportStarted",
        result: await engine.beginBackupExport(command.options),
      };
    case "readBackupExportChunk":
      return {
        kind: "backupExportChunk",
        result: await engine.readBackupExportChunk(
          command.sessionId,
          command.chunkIndex,
        ),
      };
    case "finishBackupExport":
      return {
        kind: "backupExportFinished",
        result: await engine.finishBackupExport(command.sessionId),
      };
    case "beginBackupRestore":
      return {
        kind: "backupRestoreStarted",
        result: await engine.beginBackupRestore(command.options),
      };
    case "appendBackupRestoreChunk":
      return {
        kind: "backupRestoreChunkAppended",
        result: await engine.appendBackupRestoreChunk(
          command.sessionId,
          command.bytes,
          command.chunkIndex,
        ),
      };
    case "finishBackupRestore":
      return {
        kind: "backupRestored",
        result: await engine.finishBackupRestore(command.sessionId),
      };
    case "abortBackupSession":
      return {
        kind: "backupSessionAborted",
        result: await engine.abortBackupSession(command.sessionId),
      };
  }
}

function pickPrimaryDocParams(
  params: Extract<
    AsyncProjectionAndRemoteCommand,
    { readonly method: "setContainerPrimaryDocument" }
  >["params"],
) {
  return {
    containerId: params.containerId,
    ...(params.documentId !== undefined
      ? { documentId: params.documentId }
      : {}),
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

type AsyncRemoteWorkflowCommand = Extract<
  AsyncProjectionAndRemoteCommand,
  {
    readonly method:
      | "remoteContainerMutation"
      | "remoteAuthWorkflow"
      | "remoteOrgWorkflow"
      | "remoteRootAdmin"
      | "remoteBillingWorkflow"
      | "remoteRootBillingAdmin"
      | "takeRemoteWorkflowResult";
  }
>;

async function dispatchAsyncRemoteWorkflowCommand(
  engine: AsyncEngineHost,
  command: AsyncRemoteWorkflowCommand,
  applyIfOpen: (
    status: Awaited<ReturnType<AsyncEngineHost["syncStep"]>>,
  ) => void,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "remoteContainerMutation": {
      const status = await engine.remoteContainerMutation(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteAuthWorkflow": {
      const status = await engine.remoteAuthWorkflow(command.input);
      if (command.input.operation === "logout") {
        dropSignedOutWork(syncRunner);
      }
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteOrgWorkflow": {
      const status = await engine.remoteOrgWorkflow(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteRootAdmin": {
      const status = await engine.remoteRootAdmin(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteBillingWorkflow": {
      const status = await createAsyncEngineBillingProtoMethods(
        engine.protoTransport(),
      ).remoteBillingWorkflow(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteRootBillingAdmin": {
      const status = await createAsyncEngineBillingProtoMethods(
        engine.protoTransport(),
      ).remoteRootBillingAdmin(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "takeRemoteWorkflowResult":
      return {
        kind: "remoteWorkflowResult",
        result: await engine.takeRemoteWorkflowResult(
          command.workflowId,
          command.claimToken,
        ),
      };
  }
}

type AsyncPolicyOrKeyCommand = Extract<
  AsyncProjectionAndRemoteCommand,
  {
    readonly method:
      | "getPolicyJournalStatus"
      | "abandonPolicyJournal"
      | "discardUnreadablePolicyJournal"
      | "unwrapContainerKeks";
  }
>;

async function dispatchAsyncPolicyOrKeyCommand(
  engine: AsyncEngineHost,
  command: AsyncPolicyOrKeyCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "getPolicyJournalStatus":
      return {
        kind: "policyJournalStatus",
        status: await engine.getPolicyJournalStatus(
          command.scope,
          command.signingPublicKeyBase64,
        ),
      };
    case "abandonPolicyJournal":
      return {
        abandoned: (await engine.abandonPolicyJournal(command.params))
          .abandoned,
        kind: "policyJournalAbandoned",
      };
    case "discardUnreadablePolicyJournal":
      return {
        discarded: (await engine.discardUnreadablePolicyJournal(command.params))
          .discarded,
        kind: "policyJournalDiscarded",
      };
    case "unwrapContainerKeks":
      return {
        keysByEpochId: (await engine.unwrapContainerKeks(command.params))
          .keysByEpochId,
        kind: "containerKeksUnwrapped",
      };
  }
}

async function dispatchAsyncProjectionAndRemoteCommand(
  engine: AsyncEngineHost,
  command: AsyncProjectionAndRemoteCommand,
  applyIfOpen: (
    status: Awaited<ReturnType<AsyncEngineHost["syncStep"]>>,
  ) => void,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "remoteContainerMutation":
    case "remoteAuthWorkflow":
    case "remoteOrgWorkflow":
    case "remoteRootAdmin":
    case "remoteBillingWorkflow":
    case "remoteRootBillingAdmin":
    case "takeRemoteWorkflowResult":
      return dispatchAsyncRemoteWorkflowCommand(
        engine,
        command,
        applyIfOpen,
        syncRunner,
      );
    case "getPolicyJournalStatus":
    case "abandonPolicyJournal":
    case "discardUnreadablePolicyJournal":
    case "unwrapContainerKeks":
      return dispatchAsyncPolicyOrKeyCommand(engine, command);
    case "setContainerPrimaryDocument": {
      const result = await engine.setContainerPrimaryDocument(
        pickPrimaryDocParams(command.params),
      );
      await kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed);
      return {
        kind: "containerPrimaryDocumentUpdated",
        result,
      };
    }
    case "listRecoveryFolders":
      return {
        kind: "recoveryFolders",
        recoveryFolders: await engine.listRecoveryFolders({
          ...(command.currentOrganizationId !== undefined
            ? { currentOrganizationId: command.currentOrganizationId }
            : {}),
          ...(command.accessibleOrganizationIds !== undefined
            ? { accessibleOrganizationIds: command.accessibleOrganizationIds }
            : {}),
        }),
      };
    case "discardRecoveryFolder":
      return {
        kind: "recoveryFolderDiscarded",
        result: await engine.discardRecoveryFolder(
          command.containerId,
          command.organizationId,
          command.expectedRevision,
        ),
      };
    case "listPendingDownloads":
      return {
        items: await engine.listPendingDownloads(),
        kind: "pendingDownloads",
      };
    case "listDownloadHistory":
      return {
        items: await engine.listDownloadHistory(),
        kind: "downloadHistory",
      };
    case "clearDownloadHistory":
      return {
        cleared: (await engine.clearDownloadHistory()).cleared,
        kind: "downloadHistoryCleared",
      };
    case "listBlobInfo":
      return {
        kind: "blobInfoList",
        result: await engine.listBlobInfo(command.input),
      };
    case "inspectDocumentBlame":
      return {
        kind: "documentBlame",
        result: await engine.inspectDocumentBlame(command.params),
      };
    case "measureOrgDeviceDataUsage":
      return {
        kind: "orgDeviceDataUsage",
        usage: await engine.measureOrgDeviceDataUsage(command.organizationId),
      };
    case "clearRemoteSyncState":
      return {
        kind: "remoteSyncStateCleared",
        result: await engine.clearRemoteSyncState(command.params),
      };
  }
}

export async function dispatchAsyncWorkflowCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineWorkflowCommand,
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
    case "beginBackupExport":
    case "readBackupExportChunk":
    case "finishBackupExport":
    case "beginBackupRestore":
    case "appendBackupRestoreChunk":
    case "finishBackupRestore":
    case "abortBackupSession":
      return dispatchAsyncBackupStreamCommand(engine, command);
    default:
      return dispatchAsyncProjectionAndRemoteCommand(
        engine,
        command,
        applyIfOpen,
        syncRunner,
        isClosed,
      );
  }
}
