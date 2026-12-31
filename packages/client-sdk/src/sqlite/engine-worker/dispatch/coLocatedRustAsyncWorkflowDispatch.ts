import type { CoreAsyncTransport } from "@tearleads/core";
import { createAsyncEngineBillingProtoMethods } from "@tearleads/core/engine-billing";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineWorkflowCommand } from "../coLocatedRustEngineWorkflowProtocol";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "../protocol/coLocatedRustEngineProtocol";
import {
  type DispatchEngineHost,
  type EngineDispatchSync,
  editFolderThenKickAfterWrite,
} from "./coLocatedRustDispatchSync";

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
  engine: DispatchEngineHost,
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
      | "openIdentity"
      | "closeIdentity"
      | "remoteContainerMutation"
      | "remoteAuthWorkflow"
      | "remoteOrgWorkflow"
      | "remoteRootAdmin"
      | "remoteBillingWorkflow"
      | "remoteRootBillingAdmin"
      | "takeRemoteWorkflowResult";
  }
>;

function requireAsyncBillingTransport(
  engine: DispatchEngineHost,
  method: "remoteBillingWorkflow" | "remoteRootBillingAdmin",
): CoreAsyncTransport {
  if (typeof engine.protoTransport !== "function") {
    throw new Error(
      `DirectEngineHost must provide protoTransport() to execute '${method}'`,
    );
  }
  const transport = engine.protoTransport();
  return { dispatch: async (bytes) => transport.dispatch(bytes) };
}

async function dispatchAsyncRemoteWorkflowCommand(
  engine: DispatchEngineHost,
  command: AsyncRemoteWorkflowCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  const applyIfOpen = (status: EngineWasmSyncStatus) =>
    sync.applyStatus(status);
  switch (command.method) {
    case "openIdentity":
      return {
        kind: "identityOpened",
        result: await engine.openIdentity(command.keyPairs),
      };
    case "closeIdentity":
      await engine.closeIdentity();
      return { kind: "identityClosed" };
    case "remoteContainerMutation": {
      const status = await engine.remoteContainerMutation(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteAuthWorkflow": {
      const status = await engine.remoteAuthWorkflow(command.input);
      if (command.input.operation === "logout") {
        sync.dropSignedOutWork();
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
        requireAsyncBillingTransport(engine, command.method),
      ).remoteBillingWorkflow(command.input);
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "remoteRootBillingAdmin": {
      const status = await createAsyncEngineBillingProtoMethods(
        requireAsyncBillingTransport(engine, command.method),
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

type AsyncPolicyJournalCommand = Extract<
  AsyncProjectionAndRemoteCommand,
  {
    readonly method:
      | "getPolicyJournalStatus"
      | "abandonPolicyJournal"
      | "discardUnreadablePolicyJournal";
  }
>;

async function dispatchAsyncPolicyJournalCommand(
  engine: DispatchEngineHost,
  command: AsyncPolicyJournalCommand,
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
  }
}

async function dispatchAsyncDownloadAndAttributionCommand(
  engine: DispatchEngineHost,
  command: Extract<
    AsyncProjectionAndRemoteCommand,
    {
      method:
        | "listPendingDownloads"
        | "listDownloadHistory"
        | "clearDownloadHistory"
        | "listBlobInfo"
        | "listBlobAttribution"
        | "listContainerAttribution"
        | "listDocumentAttribution"
        | "inspectDocumentBlame"
        | "inspectFieldHistory"
        | "inspectRowHistory"
        | "inspectDeletedRegions"
        | "inspectDeletedRows"
        | "verifyProvenanceBundle";
    }
  >,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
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
    case "listBlobAttribution":
      return {
        kind: "blobAttribution",
        result: await engine.listBlobAttribution(command.params),
      };
    case "listContainerAttribution":
      return {
        kind: "containerAttribution",
        result: await engine.listContainerAttribution(command.params),
      };
    case "listDocumentAttribution":
      return {
        kind: "documentAttribution",
        result: await engine.listDocumentAttribution(command.params),
      };
    case "inspectDocumentBlame":
      return {
        kind: "documentBlame",
        result: await engine.inspectDocumentBlame(command.params),
      };
    case "inspectFieldHistory":
      return {
        kind: "fieldHistory",
        result: await engine.inspectFieldHistory(command.params),
      };
    case "inspectRowHistory":
      return {
        kind: "rowHistory",
        result: await engine.inspectRowHistory(command.params),
      };
    case "inspectDeletedRegions":
      return {
        kind: "deletedRegions",
        result: await engine.inspectDeletedRegions(command.params),
      };
    case "inspectDeletedRows":
      return {
        kind: "deletedRows",
        result: await engine.inspectDeletedRows(command.params),
      };
    case "verifyProvenanceBundle":
      return {
        kind: "provenanceBundleVerified",
        result: await engine.verifyProvenanceBundle(command.params),
      };
  }
}

async function dispatchAsyncProjectionAndRemoteCommand(
  engine: DispatchEngineHost,
  command: AsyncProjectionAndRemoteCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "openIdentity":
    case "closeIdentity":
    case "remoteContainerMutation":
    case "remoteAuthWorkflow":
    case "remoteOrgWorkflow":
    case "remoteRootAdmin":
    case "remoteBillingWorkflow":
    case "remoteRootBillingAdmin":
    case "takeRemoteWorkflowResult":
      return dispatchAsyncRemoteWorkflowCommand(engine, command, sync);
    case "getPolicyJournalStatus":
    case "abandonPolicyJournal":
    case "discardUnreadablePolicyJournal":
      return dispatchAsyncPolicyJournalCommand(engine, command);
    case "listPendingDownloads":
    case "listDownloadHistory":
    case "clearDownloadHistory":
    case "listBlobInfo":
    case "listBlobAttribution":
    case "listContainerAttribution":
    case "listDocumentAttribution":
    case "inspectDocumentBlame":
    case "inspectFieldHistory":
    case "inspectRowHistory":
    case "inspectDeletedRegions":
    case "inspectDeletedRows":
    case "verifyProvenanceBundle":
      return dispatchAsyncDownloadAndAttributionCommand(engine, command);
    case "setContainerPrimaryDocument": {
      const result = await editFolderThenKickAfterWrite(
        () => sync.kickAfterWrite(),
        () =>
          engine.setContainerPrimaryDocument(
            pickPrimaryDocParams(command.params),
          ),
      );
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
  engine: DispatchEngineHost,
  command: CoLocatedRustEngineWorkflowCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "beginBackupExport":
    case "readBackupExportChunk":
    case "finishBackupExport":
    case "beginBackupRestore":
    case "appendBackupRestoreChunk":
    case "abortBackupSession":
      return dispatchAsyncBackupStreamCommand(engine, command);
    case "finishBackupRestore": {
      const restored = await dispatchAsyncBackupStreamCommand(engine, command);
      // The engine asks the server again for everything that the backup replaced.
      await sync.kickAfterWrite();
      return restored;
    }
    default:
      return dispatchAsyncProjectionAndRemoteCommand(engine, command, sync);
  }
}
