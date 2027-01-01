import type { CoreAsyncTransport } from "@tearleads/core";
import { createAsyncEngineBillingProtoMethods } from "@tearleads/core/engine-billing";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineWorkflowCommand,
  InspectionCommand,
  LocalWorkflowCommand,
  RemoteWorkflowCommand,
} from "../coLocatedRustEngineWorkflowProtocol";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "../protocol/coLocatedRustEngineProtocol";
import {
  type DispatchEngineHost,
  type EngineDispatchSync,
  editFolderThenKickAfterWrite,
} from "./coLocatedRustDispatchSync";
import { answer, pickDefined } from "./commandAnswers";

function asyncBillingMethods(
  engine: DispatchEngineHost,
  method: "remoteBillingWorkflow" | "remoteRootBillingAdmin",
) {
  if (typeof engine.protoTransport !== "function") {
    throw new Error(
      `DirectEngineHost must provide protoTransport() to execute '${method}'`,
    );
  }
  const transport = engine.protoTransport();
  const asyncTransport: CoreAsyncTransport = {
    dispatch: async (bytes) => transport.dispatch(bytes),
  };
  return createAsyncEngineBillingProtoMethods(asyncTransport);
}

// Each of these runs its own group of commands and hands the rest to the one
// above it, so that the compiler sees every command run.
async function dispatchLocalWorkflowCommand(
  engine: DispatchEngineHost,
  command: LocalWorkflowCommand,
  sync: EngineDispatchSync,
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
    case "abandonPolicyJournal": {
      const { abandoned } = await engine.abandonPolicyJournal(command.params);
      return { abandoned, kind: "policyJournalAbandoned" };
    }
    case "discardUnreadablePolicyJournal": {
      const { discarded } = await engine.discardUnreadablePolicyJournal(
        command.params,
      );
      return { discarded, kind: "policyJournalDiscarded" };
    }
    case "setContainerPrimaryDocument":
      return answer(
        "containerPrimaryDocumentUpdated",
        await editFolderThenKickAfterWrite(
          () => sync.kickAfterWrite(),
          () =>
            engine.setContainerPrimaryDocument({
              containerId: command.params.containerId,
              ...pickDefined(command.params, "documentId", "userId"),
            }),
        ),
      );
    case "listRecoveryFolders":
      return {
        kind: "recoveryFolders",
        recoveryFolders: await engine.listRecoveryFolders(
          pickDefined(
            command,
            "currentOrganizationId",
            "accessibleOrganizationIds",
          ),
        ),
      };
    case "discardRecoveryFolder":
      return answer(
        "recoveryFolderDiscarded",
        await engine.discardRecoveryFolder(
          command.containerId,
          command.organizationId,
          command.expectedRevision,
        ),
      );
    case "measureOrgDeviceDataUsage":
      return {
        kind: "orgDeviceDataUsage",
        usage: await engine.measureOrgDeviceDataUsage(command.organizationId),
      };
    case "clearRemoteSyncState":
      return answer(
        "remoteSyncStateCleared",
        await engine.clearRemoteSyncState(command.params),
      );
  }
}

async function dispatchInspectionCommand(
  engine: DispatchEngineHost,
  command: InspectionCommand | LocalWorkflowCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "listPendingDownloads": {
      const items = await engine.listPendingDownloads();
      return { items, kind: "pendingDownloads" };
    }
    case "listDownloadHistory": {
      const items = await engine.listDownloadHistory();
      return { items, kind: "downloadHistory" };
    }
    case "clearDownloadHistory": {
      const { cleared } = await engine.clearDownloadHistory();
      return { cleared, kind: "downloadHistoryCleared" };
    }
    case "listBlobInfo":
      return answer("blobInfoList", await engine.listBlobInfo(command.input));
    case "listBlobAttribution":
      return answer(
        "blobAttribution",
        await engine.listBlobAttribution(command.params),
      );
    case "listContainerAttribution":
      return answer(
        "containerAttribution",
        await engine.listContainerAttribution(command.params),
      );
    case "listDocumentAttribution":
      return answer(
        "documentAttribution",
        await engine.listDocumentAttribution(command.params),
      );
    case "inspectDocumentBlame":
      return answer(
        "documentBlame",
        await engine.inspectDocumentBlame(command.params),
      );
    case "inspectFieldHistory":
      return answer(
        "fieldHistory",
        await engine.inspectFieldHistory(command.params),
      );
    case "inspectRowHistory":
      return answer(
        "rowHistory",
        await engine.inspectRowHistory(command.params),
      );
    case "inspectDeletedRegions":
      return answer(
        "deletedRegions",
        await engine.inspectDeletedRegions(command.params),
      );
    case "inspectDeletedRows":
      return answer(
        "deletedRows",
        await engine.inspectDeletedRows(command.params),
      );
    case "verifyProvenanceBundle":
      return answer(
        "provenanceBundleVerified",
        await engine.verifyProvenanceBundle(command.params),
      );
    default:
      return dispatchLocalWorkflowCommand(engine, command, sync);
  }
}

async function dispatchRemoteWorkflowCommand(
  engine: DispatchEngineHost,
  command: RemoteWorkflowCommand | InspectionCommand | LocalWorkflowCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  const applied = (status: EngineWasmSyncStatus): EngineClientCommandResult => {
    sync.applyStatus(status);
    return { kind: "syncStatus", status };
  };
  switch (command.method) {
    case "openIdentity":
      return answer(
        "identityOpened",
        await engine.openIdentity(command.keyPairs),
      );
    case "closeIdentity":
      await engine.closeIdentity();
      return { kind: "identityClosed" };
    case "remoteContainerMutation":
      return applied(await engine.remoteContainerMutation(command.input));
    case "remoteAuthWorkflow": {
      const status = await engine.remoteAuthWorkflow(command.input);
      if (command.input.operation === "logout") {
        sync.dropSignedOutWork();
      }
      return applied(status);
    }
    case "remoteOrgWorkflow":
      return applied(await engine.remoteOrgWorkflow(command.input));
    case "remoteRootAdmin":
      return applied(await engine.remoteRootAdmin(command.input));
    case "remoteBillingWorkflow":
      return applied(
        await asyncBillingMethods(engine, command.method).remoteBillingWorkflow(
          command.input,
        ),
      );
    case "remoteRootBillingAdmin":
      return applied(
        await asyncBillingMethods(
          engine,
          command.method,
        ).remoteRootBillingAdmin(command.input),
      );
    case "takeRemoteWorkflowResult":
      return answer(
        "remoteWorkflowResult",
        await engine.takeRemoteWorkflowResult(
          command.workflowId,
          command.claimToken,
        ),
      );
    default:
      return dispatchInspectionCommand(engine, command, sync);
  }
}

export async function dispatchAsyncWorkflowCommand(
  engine: DispatchEngineHost,
  command: CoLocatedRustEngineWorkflowCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "beginBackupExport":
      return answer(
        "backupExportStarted",
        await engine.beginBackupExport(command.options),
      );
    case "readBackupExportChunk":
      return answer(
        "backupExportChunk",
        await engine.readBackupExportChunk(
          command.sessionId,
          command.chunkIndex,
        ),
      );
    case "finishBackupExport":
      return answer(
        "backupExportFinished",
        await engine.finishBackupExport(command.sessionId),
      );
    case "beginBackupRestore":
      return answer(
        "backupRestoreStarted",
        await engine.beginBackupRestore(command.options),
      );
    case "appendBackupRestoreChunk":
      return answer(
        "backupRestoreChunkAppended",
        await engine.appendBackupRestoreChunk(
          command.sessionId,
          command.bytes,
          command.chunkIndex,
        ),
      );
    case "finishBackupRestore": {
      const result = await engine.finishBackupRestore(command.sessionId);
      // The engine asks the server again for everything that the backup replaced.
      await sync.kickAfterWrite();
      return { kind: "backupRestored", result };
    }
    case "abortBackupSession":
      return answer(
        "backupSessionAborted",
        await engine.abortBackupSession(command.sessionId),
      );
    default:
      return dispatchRemoteWorkflowCommand(engine, command, sync);
  }
}
