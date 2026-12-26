import type { CoreWasmTransport } from "@tearleads/core";
import { createEngineBillingProtoMethods } from "@tearleads/core/engine-billing";
import type {
  EngineDomainMethods,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineWorkflowCommand,
  CoLocatedRustEngineWorkflowResultPayload,
} from "./coLocatedRustEngineWorkflowProtocol";
import {
  dropSignedOutWork,
  editFolderThenKickSync,
  kickActiveSyncAfterWrite,
} from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

export type WorkflowDispatchResult =
  | CoLocatedRustEngineWorkflowResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type BackupStreamCommand = Extract<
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

type ProjectionAndRemoteCommand = Exclude<
  CoLocatedRustEngineWorkflowCommand,
  BackupStreamCommand
>;

function dispatchBackupStreamCommand(
  engine: EngineDomainMethods,
  request: BackupStreamCommand,
): WorkflowDispatchResult {
  switch (request.method) {
    case "beginBackupExport":
      return {
        kind: "backupExportStarted",
        result: engine.beginBackupExport(request.options),
      };
    case "readBackupExportChunk":
      return {
        kind: "backupExportChunk",
        result: engine.readBackupExportChunk(
          request.sessionId,
          request.chunkIndex,
        ),
      };
    case "finishBackupExport":
      return {
        kind: "backupExportFinished",
        result: engine.finishBackupExport(request.sessionId),
      };
    case "beginBackupRestore":
      return {
        kind: "backupRestoreStarted",
        result: engine.beginBackupRestore(request.options),
      };
    case "appendBackupRestoreChunk":
      return {
        kind: "backupRestoreChunkAppended",
        result: engine.appendBackupRestoreChunk(
          request.sessionId,
          request.bytes,
          request.chunkIndex,
        ),
      };
    case "finishBackupRestore":
      return {
        kind: "backupRestored",
        result: engine.finishBackupRestore(request.sessionId),
      };
    case "abortBackupSession":
      return {
        kind: "backupSessionAborted",
        result: engine.abortBackupSession(request.sessionId),
      };
  }
}

function pickPrimaryDocParams(
  params: Extract<
    ProjectionAndRemoteCommand,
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

type WorkflowEngineHost = EngineDomainMethods &
  EngineWasmSyncMethods & {
    protoTransport?(): CoreWasmTransport;
  };

function requireBillingProtoTransport(
  engine: WorkflowEngineHost,
  method: "remoteBillingWorkflow" | "remoteRootBillingAdmin",
): CoreWasmTransport {
  if (typeof engine.protoTransport !== "function") {
    throw new Error(
      `DirectEngineHost must provide protoTransport() to execute '${method}'`,
    );
  }
  return engine.protoTransport();
}

type RemoteWorkflowCommand = Extract<
  ProjectionAndRemoteCommand,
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

function dispatchRemoteWorkflowCommand(
  engine: WorkflowEngineHost,
  request: RemoteWorkflowCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): WorkflowDispatchResult {
  switch (request.method) {
    case "openIdentity":
      return {
        kind: "identityOpened",
        result: engine.openIdentity(request.keyPairs),
      };
    case "closeIdentity":
      engine.closeIdentity();
      return { kind: "identityClosed" };
    case "remoteContainerMutation": {
      const status = engine.remoteContainerMutation(request.input);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "remoteAuthWorkflow": {
      const status = engine.remoteAuthWorkflow(request.input);
      if (request.input.operation === "logout") {
        dropSignedOutWork(syncRunner);
      }
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "remoteOrgWorkflow": {
      const status = engine.remoteOrgWorkflow(request.input);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "remoteRootAdmin": {
      const status = engine.remoteRootAdmin(request.input);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "remoteBillingWorkflow": {
      const status = createEngineBillingProtoMethods(
        requireBillingProtoTransport(engine, request.method),
      ).remoteBillingWorkflow(request.input);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "remoteRootBillingAdmin": {
      const status = createEngineBillingProtoMethods(
        requireBillingProtoTransport(engine, request.method),
      ).remoteRootBillingAdmin(request.input);
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "takeRemoteWorkflowResult":
      return {
        kind: "remoteWorkflowResult",
        result: engine.takeRemoteWorkflowResult(
          request.workflowId,
          request.claimToken,
        ),
      };
  }
}

type PolicyJournalCommand = Extract<
  ProjectionAndRemoteCommand,
  {
    readonly method:
      | "getPolicyJournalStatus"
      | "abandonPolicyJournal"
      | "discardUnreadablePolicyJournal";
  }
>;

function dispatchPolicyJournalCommand(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: PolicyJournalCommand,
): WorkflowDispatchResult {
  switch (request.method) {
    case "getPolicyJournalStatus":
      return {
        kind: "policyJournalStatus",
        status: engine.getPolicyJournalStatus(
          request.scope,
          request.signingPublicKeyBase64,
        ),
      };
    case "abandonPolicyJournal":
      return {
        abandoned: engine.abandonPolicyJournal(request.params).abandoned,
        kind: "policyJournalAbandoned",
      };
    case "discardUnreadablePolicyJournal":
      return {
        discarded: engine.discardUnreadablePolicyJournal(request.params)
          .discarded,
        kind: "policyJournalDiscarded",
      };
  }
}

function dispatchProjectionAndRemoteCommand(
  engine: WorkflowEngineHost,
  request: ProjectionAndRemoteCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): WorkflowDispatchResult {
  switch (request.method) {
    case "openIdentity":
    case "closeIdentity":
    case "remoteContainerMutation":
    case "remoteAuthWorkflow":
    case "remoteOrgWorkflow":
    case "remoteRootAdmin":
    case "remoteBillingWorkflow":
    case "remoteRootBillingAdmin":
    case "takeRemoteWorkflowResult":
      return dispatchRemoteWorkflowCommand(engine, request, syncRunner);
    case "getPolicyJournalStatus":
    case "abandonPolicyJournal":
    case "discardUnreadablePolicyJournal":
      return dispatchPolicyJournalCommand(engine, request);
    case "setContainerPrimaryDocument": {
      const result = editFolderThenKickSync(engine, syncRunner, () =>
        engine.setContainerPrimaryDocument(
          pickPrimaryDocParams(request.params),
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
        recoveryFolders: engine.listRecoveryFolders({
          ...(request.currentOrganizationId !== undefined
            ? { currentOrganizationId: request.currentOrganizationId }
            : {}),
          ...(request.accessibleOrganizationIds !== undefined
            ? { accessibleOrganizationIds: request.accessibleOrganizationIds }
            : {}),
        }),
      };
    case "discardRecoveryFolder":
      return {
        kind: "recoveryFolderDiscarded",
        result: engine.discardRecoveryFolder(
          request.containerId,
          request.organizationId,
          request.expectedRevision,
        ),
      };
    case "listPendingDownloads":
      return {
        items: engine.listPendingDownloads(),
        kind: "pendingDownloads",
      };
    case "listDownloadHistory":
      return {
        items: engine.listDownloadHistory(),
        kind: "downloadHistory",
      };
    case "clearDownloadHistory":
      return {
        cleared: engine.clearDownloadHistory().cleared,
        kind: "downloadHistoryCleared",
      };
    case "listBlobInfo":
      return {
        kind: "blobInfoList",
        result: engine.listBlobInfo(request.input),
      };
    case "inspectDocumentBlame":
      return {
        kind: "documentBlame",
        result: engine.inspectDocumentBlame(request.params),
      };
    case "measureOrgDeviceDataUsage":
      return {
        kind: "orgDeviceDataUsage",
        usage: engine.measureOrgDeviceDataUsage(request.organizationId),
      };
    case "clearRemoteSyncState":
      return {
        kind: "remoteSyncStateCleared",
        result: engine.clearRemoteSyncState(request.params),
      };
  }
}

export function dispatchWorkflowEngineCommand(
  engine: WorkflowEngineHost,
  request: CoLocatedRustEngineWorkflowCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): WorkflowDispatchResult {
  switch (request.method) {
    case "beginBackupExport":
    case "readBackupExportChunk":
    case "finishBackupExport":
    case "beginBackupRestore":
    case "appendBackupRestoreChunk":
    case "abortBackupSession":
      return dispatchBackupStreamCommand(engine, request);
    case "finishBackupRestore": {
      const restored = dispatchBackupStreamCommand(engine, request);
      // The engine asks the server again for everything that the backup replaced.
      kickActiveSyncAfterWrite(engine, syncRunner);
      return restored;
    }
    default:
      return dispatchProjectionAndRemoteCommand(engine, request, syncRunner);
  }
}
