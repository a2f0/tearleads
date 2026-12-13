import {
  type AsyncEngineHost,
  dispatchAsyncEngineSliceSnapshot,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineMutationCommand } from "../sqlite/engine-worker/coLocatedRustEngineMutationProtocol";
import type { CoLocatedRustEngineQueryCommand } from "../sqlite/engine-worker/coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustEngineWorkflowCommand } from "../sqlite/engine-worker/coLocatedRustEngineWorkflowProtocol";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
} from "./engineClientTypes";
import { dispatchAsyncQueryOrSyncCommand } from "./remoteEngineQueryDispatch";
import {
  type AsyncSessionBackfillCommand,
  dispatchAsyncSessionCommand,
  kickActiveAsyncSyncAfterWrite,
} from "./remoteEngineSessionDispatch";
import { dispatchAsyncWorkflowCommand } from "./remoteEngineWorkflowDispatch";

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

type SyncRemoteCommand = Extract<
  EngineClientCommand,
  {
    readonly method:
      | "syncStart"
      | "syncSetSession"
      | "syncInstallCredentials"
      | "syncNow"
      | "syncStatus"
      | "syncLogout";
  }
>;

type ExtraRemoteCommand = Exclude<
  EngineClientCommand,
  CoreRemoteCommand | SyncRemoteCommand
>;

async function dispatchCoreCommand(
  engine: AsyncEngineHost,
  command: CoreRemoteCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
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
      await kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed);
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

async function dispatchSyncCommand(
  engine: AsyncEngineHost,
  command: SyncRemoteCommand,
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
    case "syncStart": {
      syncRunner?.stop();
      await engine.syncInit(command.config);
      if (command.session !== undefined) {
        await engine.syncSetSession(command.session);
        if (command.initialCrawl !== false) {
          await engine.syncRequestCrawl();
        }
      }
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetSession": {
      await engine.syncSetSession(command.session);
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncInstallCredentials": {
      await engine.syncInstallCredentials(command.credentials);
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncNow": {
      await engine.syncRequestCrawl({
        ...(command.parentId !== undefined
          ? { parentId: command.parentId }
          : {}),
        ...(command.containerId !== undefined
          ? { containerId: command.containerId }
          : {}),
      });
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncStatus":
      return { kind: "syncStatus", status: await engine.syncStatus() };
    case "syncLogout": {
      syncRunner?.abortInFlightFetches();
      const status = await engine.syncLogout();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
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
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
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
      return dispatchAsyncSessionCommand(engine, command, syncRunner, isClosed);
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
    case "inspectDocumentBlame":
    case "measureOrgDeviceDataUsage":
    case "getPolicyJournalStatus":
    case "abandonPolicyJournal":
    case "discardUnreadablePolicyJournal":
    case "remoteContainerMutation":
    case "remoteAuthWorkflow":
    case "remoteOrgWorkflow":
    case "remoteRootAdmin":
    case "takeRemoteWorkflowResult":
      return dispatchAsyncWorkflowCommand(
        engine,
        command,
        syncRunner,
        isClosed,
      );
    case "getOrgReadModel":
    case "listOrgSyncPauses":
    case "setOrgSyncPause":
    case "listLocalIntents":
    case "listLocalSyncNotices":
    case "listSecurityIncidents":
    case "getDeviceEnrollment":
    case "listSliceRevisions":
    case "getSliceSnapshot":
      return dispatchOrgSliceExtra(engine, command);
    default:
      return dispatchAsyncQueryOrSyncCommand(
        engine,
        command,
        syncRunner,
        isClosed,
      );
  }
}

export function dispatchAsyncRustEngineCommand(
  engine: AsyncEngineHost,
  command: EngineClientCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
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
      return dispatchCoreCommand(engine, command, syncRunner, isClosed);
    case "syncStart":
    case "syncSetSession":
    case "syncInstallCredentials":
    case "syncNow":
    case "syncStatus":
    case "syncLogout":
      return dispatchSyncCommand(engine, command, syncRunner, isClosed);
    default:
      return dispatchExtraCommand(engine, command, syncRunner, isClosed);
  }
}
