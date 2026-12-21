import {
  type AsyncEngineHost,
  dispatchAsyncEngineSliceSnapshot,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncQueryOrSyncCommand } from "./coLocatedRustAsyncQueryDispatch";
import {
  type AsyncSessionBackfillCommand,
  dispatchAsyncSessionCommand,
} from "./coLocatedRustAsyncSessionDispatch";
import {
  dispatchAsyncSyncCommand,
  type SyncRemoteCommand,
} from "./coLocatedRustAsyncSyncDispatch";
import { dispatchAsyncWorkflowCommand } from "./coLocatedRustAsyncWorkflowDispatch";
import type { CoLocatedRustEngineCommand as EngineClientCommand } from "./coLocatedRustCommandTypes";
import {
  createRunnerDispatchSync,
  type EngineDispatchSync,
} from "./coLocatedRustDispatchSync";
import type { CoLocatedRustEngineMutationCommand } from "./coLocatedRustEngineMutationProtocol";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "./coLocatedRustEngineProtocol";
import type { CoLocatedRustEngineQueryCommand } from "./coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustEngineWorkflowCommand } from "./coLocatedRustEngineWorkflowProtocol";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

type CoreRemoteCommand = Extract<
  EngineClientCommand,
  {
    readonly method:
      | "version"
      | "migrateSchema"
      | "upsertContainer"
      | "listContainers"
      | "saveDocument"
      | "readDocument"
      | "listDocuments"
      | "searchDocuments"
      | "queryCalendar"
      | "writeBlob"
      | "readBlob"
      | "deleteBlob"
      | "exportBackup"
      | "inspectBackup"
      | "restoreBackup";
  }
>;

type ExtraRemoteCommand = Exclude<
  EngineClientCommand,
  CoreRemoteCommand | SyncRemoteCommand
>;

async function dispatchCoreCommand(
  engine: AsyncEngineHost,
  command: CoreRemoteCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "version":
      return { kind: "version", version: await engine.version() };
    case "migrateSchema":
      return { kind: "migrated", result: await engine.migrateSchema() };
    case "upsertContainer":
      return {
        id: (await engine.upsertContainer(command.params)).id,
        kind: "containerUpserted",
      };
    case "listContainers":
      return {
        containers: await engine.listContainers(command.organizationId),
        kind: "containers",
      };
    case "saveDocument": {
      const result = await engine.saveDocument(command.params);
      await sync.kickAfterWrite();
      return { kind: "documentSaved", result };
    }
    case "readDocument":
      return {
        document: await engine.readDocument(command.localId),
        kind: "documentRead",
      };
    case "listDocuments":
      return {
        documents: await engine.listDocuments(command.containerId),
        kind: "documents",
      };
    case "searchDocuments":
      return {
        kind: "searchResults",
        localIds: await engine.searchDocuments(command.query, command.limit),
      };
    case "queryCalendar":
      return {
        items: await engine.queryCalendar(command.startDate, command.endDate),
        kind: "calendarItems",
      };
    case "writeBlob":
      return {
        byteLength: (await engine.writeBlob(command.storageKey, command.bytes))
          .byteLength,
        kind: "blobWritten",
      };
    case "readBlob":
      return {
        bytes: await engine.readBlob(command.storageKey),
        kind: "blobRead",
      };
    case "deleteBlob":
      await engine.deleteBlob(command.storageKey);
      return { kind: "blobDeleted" };
    case "exportBackup":
      return {
        kind: "backupExported",
        result: await engine.exportBackup(command.options),
      };
    case "inspectBackup":
      return {
        kind: "backupInspected",
        result: await engine.inspectBackup(
          command.archiveBytes,
          command.password,
        ),
      };
    case "restoreBackup":
      return {
        kind: "backupRestored",
        result: await engine.restoreBackup(
          command.archiveBytes,
          command.options,
        ),
      };
  }
}

type ContainerDocExtraCommand = Extract<
  ExtraRemoteCommand,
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

type OrgSliceExtraCommand = Exclude<
  ExtraRemoteCommand,
  | ContainerDocExtraCommand
  | AsyncSessionBackfillCommand
  | CoLocatedRustEngineMutationCommand
  | CoLocatedRustEngineQueryCommand
  | CoLocatedRustEngineWorkflowCommand
>;

async function dispatchContainerDocExtra(
  engine: AsyncEngineHost,
  command: ContainerDocExtraCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "getContainer":
      return {
        container: await engine.getContainer(command.containerId),
        kind: "container",
      };
    case "listChildContainers":
      return {
        containers: await engine.listChildContainers(command.parentId),
        kind: "containers",
      };
    case "deleteContainers":
      return {
        deletedCount: (
          await engine.deleteContainers(
            command.ids,
            command.force !== undefined ? { force: command.force } : undefined,
          )
        ).deletedCount,
        kind: "containersDeleted",
      };
    case "searchContainers":
      return {
        containerIds: await engine.searchContainers(
          command.query,
          command.limit,
        ),
        kind: "containerSearchResults",
      };
    case "recordContainerTombstone":
      return {
        kind: "containerTombstone",
        tombstone: await engine.recordContainerTombstone(
          command.containerId,
          command.reason,
          command.updatedAt,
        ),
      };
    case "deleteDocument":
      return {
        kind: "documentDeleted",
        result: await engine.deleteDocument(command.localId, {
          ...(command.force !== undefined ? { force: command.force } : {}),
          ...(command.onlyIf !== undefined ? { onlyIf: command.onlyIf } : {}),
          ...(command.purgeBlobs !== undefined
            ? { purgeBlobs: command.purgeBlobs }
            : {}),
        }),
      };
    case "setDocumentContainerLinks":
      return {
        containerIds: await engine.setDocumentContainerLinks(
          command.localId,
          command.containerIds,
        ),
        kind: "documentContainerLinks",
      };
    case "listDocumentContainerLinks":
      return {
        containerIds: await engine.listDocumentContainerLinks(command.localId),
        kind: "documentContainerLinks",
      };
    case "listDocumentHistory":
      return {
        kind: "documentHistory",
        updates: await engine.listDocumentHistory(command.localId, {
          ...(command.includePayloads !== undefined
            ? { includePayloads: command.includePayloads }
            : {}),
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
        }),
      };
    case "listContacts":
      return {
        contacts: await engine.listContacts(command.containerId, command.limit),
        kind: "contacts",
      };
  }
}

async function dispatchOrgSliceExtra(
  engine: AsyncEngineHost,
  command: OrgSliceExtraCommand,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "getOrgReadModel":
      return {
        kind: "orgReadModel",
        readModel: await engine.getOrgReadModel(
          command.organizationId,
          command.requesterUserId,
        ),
      };
    case "listOrgSyncPauses":
      return {
        kind: "orgSyncPauses",
        pauses: await engine.listOrgSyncPauses(),
      };
    case "setOrgSyncPause": {
      const updated = await engine.setOrgSyncPause(
        command.organizationId,
        command.paused,
        command.resumeNonce,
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
        intents: await engine.listLocalIntents({
          ...(command.lane !== undefined ? { lane: command.lane } : {}),
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
          ...(command.status !== undefined ? { status: command.status } : {}),
        }),
        kind: "localIntents",
      };
    case "listLocalSyncNotices":
      return {
        kind: "localSyncNotices",
        notices: await engine.listLocalSyncNotices(),
      };
    case "listSecurityIncidents":
      return {
        incidents: await engine.listSecurityIncidents(command.limit),
        kind: "securityIncidents",
      };
    case "recordSecurityIncident":
      return {
        incident: await engine.recordSecurityIncident(command.input),
        kind: "securityIncidentRecorded",
      };
    case "getDeviceEnrollment":
      return {
        enrollment: await engine.getDeviceEnrollment(
          command.identityTrustDomain,
          command.userId,
        ),
        kind: "deviceEnrollment",
      };
    case "listSliceRevisions":
      return {
        kind: "sliceRevisions",
        revisions: await engine.listSliceRevisions(),
      };
    case "getSliceSnapshot":
      return {
        kind: "sliceSnapshot",
        snapshot: await dispatchAsyncEngineSliceSnapshot(engine, command),
      };
    default: {
      const exhaustive: never = command;
      throw new Error(
        `Unsupported remote Rust engine command: ${String(Reflect.get(exhaustive, "method"))}`,
      );
    }
  }
}

function dispatchExtraCommand(
  engine: AsyncEngineHost,
  command: ExtraRemoteCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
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
      return dispatchContainerDocExtra(engine, command);
    case "openDocumentSession":
    case "applyDocumentSessionEdit":
    case "closeDocumentSession":
    case "inspectDocumentHistory":
    case "runIndexBackfillBatch":
      return dispatchAsyncSessionCommand(engine, command, sync);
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
      return dispatchAsyncWorkflowCommand(engine, command, sync);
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
      return dispatchOrgSliceExtra(engine, command);
    default:
      return dispatchAsyncQueryOrSyncCommand(engine, command, sync);
  }
}

/** Every command but the sync control ones a host's own runner handles. */
export type ForwardedEngineCommand = Exclude<
  EngineClientCommand,
  SyncRemoteCommand
>;

/**
 * Runs one command that is not sync control over an async engine host,
 * leaving the sync side effects to `sync`.
 */
export function dispatchAsyncForwardedEngineCommand(
  engine: AsyncEngineHost,
  command: ForwardedEngineCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "version":
    case "migrateSchema":
    case "upsertContainer":
    case "listContainers":
    case "saveDocument":
    case "readDocument":
    case "listDocuments":
    case "searchDocuments":
    case "queryCalendar":
    case "writeBlob":
    case "readBlob":
    case "deleteBlob":
    case "exportBackup":
    case "inspectBackup":
    case "restoreBackup":
      return dispatchCoreCommand(engine, command, sync);
    default:
      return dispatchExtraCommand(engine, command, sync);
  }
}

export function isSyncControlCommand(
  command: EngineClientCommand,
): command is SyncRemoteCommand {
  switch (command.method) {
    case "syncStart":
    case "syncSetSession":
    case "syncInstallCredentials":
    case "syncNow":
    case "syncStatus":
    case "syncLogout":
    case "syncSetOnline":
      return true;
    default:
      return false;
  }
}

export function dispatchAsyncRustEngineCommand(
  engine: AsyncEngineHost,
  command: EngineClientCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  if (isSyncControlCommand(command)) {
    return dispatchAsyncSyncCommand(engine, command, syncRunner, isClosed);
  }
  return dispatchAsyncForwardedEngineCommand(
    engine,
    command,
    createRunnerDispatchSync(engine, syncRunner, isClosed),
  );
}
