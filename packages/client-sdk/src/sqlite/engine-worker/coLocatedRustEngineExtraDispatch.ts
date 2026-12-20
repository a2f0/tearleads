import type { CoreWasmTransport } from "@tearleads/core";
import {
  dispatchEngineSliceSnapshot,
  type EngineDomainMethods,
  type EngineSliceMethods,
  type EngineWasmSyncMethods,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineExtraCommand,
  CoLocatedRustEngineExtraResultPayload,
} from "./coLocatedRustEngineExtraProtocol";
import { dispatchMutationEngineCommand } from "./coLocatedRustEngineMutationDispatch";
import type { CoLocatedRustEngineMutationCommand } from "./coLocatedRustEngineMutationProtocol";
import { isMutationEngineCommand } from "./coLocatedRustEngineMutationValidators";
import { dispatchQueryOrSyncExtraCommand } from "./coLocatedRustEngineQueryDispatch";
import type { CoLocatedRustEngineQueryCommand } from "./coLocatedRustEngineQueryProtocol";
import { dispatchWorkflowEngineCommand } from "./coLocatedRustEngineWorkflowDispatch";
import type { CoLocatedRustEngineWorkflowCommand } from "./coLocatedRustEngineWorkflowProtocol";
import { kickActiveSyncAfterWrite } from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

type ExtraDispatchResult =
  | CoLocatedRustEngineExtraResultPayload
  | {
      readonly kind: "containers";
      readonly containers: ReturnType<EngineDomainMethods["listContainers"]>;
    }
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type ContainerDocExtraRequest = Extract<
  CoLocatedRustEngineExtraCommand,
  {
    readonly method:
      | "getContainer"
      | "listChildContainers"
      | "deleteContainers"
      | "searchContainers"
      | "recordContainerTombstone"
      | "deleteDocument"
      | "setDocumentContainerLinks"
      | "listDocumentContainerLinks"
      | "listDocumentHistory"
      | "listContacts";
  }
>;

type SessionBackfillExtraRequest = Extract<
  CoLocatedRustEngineExtraCommand,
  {
    readonly method:
      | "openDocumentSession"
      | "applyDocumentSessionEdit"
      | "closeDocumentSession"
      | "inspectDocumentHistory"
      | "runIndexBackfillBatch";
  }
>;

type OrgSliceExtraRequest = Exclude<
  CoLocatedRustEngineExtraCommand,
  | ContainerDocExtraRequest
  | SessionBackfillExtraRequest
  | CoLocatedRustEngineMutationCommand
  | CoLocatedRustEngineQueryCommand
  | CoLocatedRustEngineWorkflowCommand
>;

export function shouldKickSyncAfterSessionEdit(
  params: Parameters<EngineDomainMethods["applyDocumentSessionEdit"]>[0],
  snapshot: ReturnType<EngineDomainMethods["applyDocumentSessionEdit"]>,
): boolean {
  const isDeferred =
    "edit" in params &&
    (params.commitMode === "deferRemoteSync" ||
      params.commitMode === "stageOnly");
  const isFlushAction =
    "action" in params &&
    (params.action === "flush" ||
      params.action === "settleDeferredInitialUpdate");
  return (
    (snapshot.persisted === true ||
      snapshot.documentId === null ||
      isFlushAction) &&
    !isDeferred
  );
}

export function shouldKickSyncAfterSessionOpen(
  params: Parameters<EngineDomainMethods["openDocumentSession"]>[0],
  snapshot: ReturnType<EngineDomainMethods["openDocumentSession"]>,
): boolean {
  if (params.deferInitialUpdate === true) {
    // Nothing is sent yet, but the engine has planned when the document goes
    // out without its file, and only a step lets the host set its timer.
    return snapshot.deferInitialUpdate;
  }
  return (
    snapshot.queuedUpdateId !== null && snapshot.queuedUpdateId !== undefined
  );
}

export function buildIndexBackfillParams(request: {
  readonly batchLimit?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly afterDocumentLocalId?: string | undefined;
}): NonNullable<Parameters<EngineDomainMethods["runIndexBackfillBatch"]>[0]> {
  return {
    ...(request.batchLimit !== undefined
      ? { batchLimit: request.batchLimit }
      : {}),
    ...(request.readOnly !== undefined ? { readOnly: request.readOnly } : {}),
    ...(request.afterDocumentLocalId !== undefined
      ? { afterDocumentLocalId: request.afterDocumentLocalId }
      : {}),
  };
}

function dispatchSessionBackfillExtra(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: SessionBackfillExtraRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): ExtraDispatchResult {
  switch (request.method) {
    case "openDocumentSession": {
      const snapshot = engine.openDocumentSession(request.params);
      if (shouldKickSyncAfterSessionOpen(request.params, snapshot)) {
        kickActiveSyncAfterWrite(engine, syncRunner);
      }
      return {
        kind: "documentSessionSnapshot",
        snapshot,
      };
    }
    case "applyDocumentSessionEdit": {
      const snapshot = engine.applyDocumentSessionEdit(request.params);
      if (shouldKickSyncAfterSessionEdit(request.params, snapshot)) {
        kickActiveSyncAfterWrite(engine, syncRunner);
      }
      return { kind: "documentSessionSnapshot", snapshot };
    }
    case "closeDocumentSession":
      return {
        kind: "documentSessionClosed",
        result: engine.closeDocumentSession(
          request.localId,
          request.discardUnsaved !== undefined
            ? { discardUnsaved: request.discardUnsaved }
            : undefined,
        ),
      };
    case "inspectDocumentHistory":
      return {
        kind: "documentHistoryInspected",
        result: engine.inspectDocumentHistory(request.params),
      };
    case "runIndexBackfillBatch":
      return {
        kind: "indexBackfillBatch",
        result: engine.runIndexBackfillBatch(buildIndexBackfillParams(request)),
      };
  }
}

function dispatchContainerDocExtra(
  engine: EngineDomainMethods,
  request: ContainerDocExtraRequest,
): ExtraDispatchResult {
  switch (request.method) {
    case "getContainer":
      return {
        container: engine.getContainer(request.containerId),
        kind: "container",
      };
    case "listChildContainers":
      return {
        containers: engine.listChildContainers(request.parentId),
        kind: "containers",
      };
    case "deleteContainers":
      return {
        deletedCount: engine.deleteContainers(
          request.ids,
          request.force !== undefined ? { force: request.force } : undefined,
        ).deletedCount,
        kind: "containersDeleted",
      };
    case "searchContainers":
      return {
        containerIds: engine.searchContainers(request.query, request.limit),
        kind: "containerSearchResults",
      };
    case "recordContainerTombstone":
      return {
        kind: "containerTombstone",
        tombstone: engine.recordContainerTombstone(
          request.containerId,
          request.reason,
          request.updatedAt,
        ),
      };
    case "deleteDocument":
      return {
        kind: "documentDeleted",
        result: engine.deleteDocument(request.localId, {
          ...(request.force !== undefined ? { force: request.force } : {}),
          ...(request.purgeBlobs !== undefined
            ? { purgeBlobs: request.purgeBlobs }
            : {}),
        }),
      };
    case "setDocumentContainerLinks":
      return {
        containerIds: engine.setDocumentContainerLinks(
          request.localId,
          request.containerIds,
        ),
        kind: "documentContainerLinks",
      };
    case "listDocumentContainerLinks":
      return {
        containerIds: engine.listDocumentContainerLinks(request.localId),
        kind: "documentContainerLinks",
      };
    case "listDocumentHistory":
      return {
        kind: "documentHistory",
        updates: engine.listDocumentHistory(request.localId, {
          ...(request.includePayloads !== undefined
            ? { includePayloads: request.includePayloads }
            : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        }),
      };
    case "listContacts":
      return {
        contacts: engine.listContacts(request.containerId, request.limit),
        kind: "contacts",
      };
  }
}

function dispatchOrgSliceExtra(
  engine: EngineDomainMethods & EngineSliceMethods,
  request: OrgSliceExtraRequest,
): ExtraDispatchResult {
  switch (request.method) {
    case "getOrgReadModel":
      return {
        kind: "orgReadModel",
        readModel: engine.getOrgReadModel(
          request.organizationId,
          request.requesterUserId,
        ),
      };
    case "listOrgSyncPauses":
      return { kind: "orgSyncPauses", pauses: engine.listOrgSyncPauses() };
    case "setOrgSyncPause": {
      const updated = engine.setOrgSyncPause(
        request.organizationId,
        request.paused,
        request.resumeNonce,
      );
      return {
        kind: "orgSyncPauseUpdated",
        organizationId: updated.organizationId,
        paused: updated.paused,
        pausedCount: updated.pausedCount,
      };
    }
    case "listLocalIntents":
      return {
        intents: engine.listLocalIntents({
          ...(request.lane !== undefined ? { lane: request.lane } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.status !== undefined ? { status: request.status } : {}),
        }),
        kind: "localIntents",
      };
    case "listLocalSyncNotices":
      return {
        kind: "localSyncNotices",
        notices: engine.listLocalSyncNotices(),
      };
    case "listSecurityIncidents":
      return {
        incidents: engine.listSecurityIncidents(request.limit),
        kind: "securityIncidents",
      };
    case "recordSecurityIncident":
      return {
        incident: engine.recordSecurityIncident(request.input),
        kind: "securityIncidentRecorded",
      };
    case "getDeviceEnrollment":
      return {
        enrollment: engine.getDeviceEnrollment(
          request.identityTrustDomain,
          request.userId,
        ),
        kind: "deviceEnrollment",
      };
    case "listSliceRevisions":
      return {
        kind: "sliceRevisions",
        revisions: engine.listSliceRevisions(),
      };
    case "getSliceSnapshot":
      return {
        kind: "sliceSnapshot",
        snapshot: dispatchEngineSliceSnapshot(engine, request),
      };
    default: {
      const exhaustive: never = request;
      throw new Error(
        `Unsupported Rust engine command: ${String(Reflect.get(exhaustive, "method"))}`,
      );
    }
  }
}

export type ExtraEngineHost = EngineDomainMethods &
  EngineSliceMethods &
  EngineWasmSyncMethods & { protoTransport?(): CoreWasmTransport };

export function dispatchExtraEngineCommand(
  engine: ExtraEngineHost,
  request: CoLocatedRustEngineExtraCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): ExtraDispatchResult {
  if (isMutationEngineCommand(request)) {
    return dispatchMutationEngineCommand(engine, request, syncRunner);
  }
  switch (request.method) {
    case "getContainer":
    case "listChildContainers":
    case "deleteContainers":
    case "searchContainers":
    case "recordContainerTombstone":
    case "deleteDocument":
    case "setDocumentContainerLinks":
    case "listDocumentContainerLinks":
    case "listDocumentHistory":
    case "listContacts":
      return dispatchContainerDocExtra(engine, request);
    case "openDocumentSession":
    case "applyDocumentSessionEdit":
    case "closeDocumentSession":
    case "inspectDocumentHistory":
    case "runIndexBackfillBatch":
      return dispatchSessionBackfillExtra(engine, request, syncRunner);
    case "beginBackupExport":
    case "readBackupExportChunk":
    case "finishBackupExport":
    case "beginBackupRestore":
    case "appendBackupRestoreChunk":
    case "finishBackupRestore":
    case "abortBackupSession":
    case "setContainerPrimaryDocument":
    case "listRecoveryFolders":
    case "discardRecoveryFolder":
    case "listPendingDownloads":
    case "listDownloadHistory":
    case "clearDownloadHistory":
    case "listBlobInfo":
    case "inspectDocumentBlame":
    case "measureOrgDeviceDataUsage":
    case "clearRemoteSyncState":
    case "getPolicyJournalStatus":
    case "abandonPolicyJournal":
    case "discardUnreadablePolicyJournal":
    case "remoteContainerMutation":
    case "remoteAuthWorkflow":
    case "remoteOrgWorkflow":
    case "remoteRootAdmin":
    case "remoteBillingWorkflow":
    case "remoteRootBillingAdmin":
    case "takeRemoteWorkflowResult":
    case "openGroupName":
      return dispatchWorkflowEngineCommand(engine, request, syncRunner);
    case "getOrgReadModel":
    case "listOrgSyncPauses":
    case "setOrgSyncPause":
    case "listLocalIntents":
    case "listLocalSyncNotices":
    case "listSecurityIncidents":
    case "recordSecurityIncident":
    case "getDeviceEnrollment":
    case "listSliceRevisions":
    case "getSliceSnapshot":
      return dispatchOrgSliceExtra(engine, request);
    default:
      return dispatchQueryOrSyncExtraCommand(engine, request, syncRunner);
  }
}
