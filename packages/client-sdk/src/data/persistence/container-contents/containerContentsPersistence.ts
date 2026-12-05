import { and, eq, inArray, isNotNull } from "drizzle-orm";
import {
  containerHydrationTombstones,
  containers,
  containerTables,
  localIntentTables,
  localSyncNoticeTables,
} from "../../sqlite/schema";
import { containerSyncWatermarkTables } from "../../sqlite/schema/containerSyncWatermarkSchema";
import {
  documentContainerProjectionTables,
  documentProjectionTables,
} from "../../sqlite/schema/documentProjectionSchema";
import { documentTables } from "../../sqlite/schema/documentRecordSchema";
import { keyingCheckpointTables } from "../../sqlite/schema/keyingCheckpointSchema";
import { sqliteRowsPerStatement } from "../../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import {
  ensureSqlTables,
  runOncePerConnection,
  runSerializedSqlMutation,
} from "../../sqlite/sqlSchema";
import {
  DocumentRecordRepository,
  installDocumentPeerRebase,
} from "../documents/records";
import {
  hasQueuedDocumentUpdates,
  settleQueuedDocumentUpdatesInTransaction,
} from "../documents/records/documentPendingUpdatePersistence";
import { getLatestTimestamp } from "../latestTimestamp";
import { containerMetadataRevalidationPersistence } from "./containerMetadataRevalidations";
import {
  claimDormantMetadataSweepAttempt,
  completeDormantMetadataSweepRequest,
  listDormantMetadataSweepRequests,
} from "./dormantMetadataSweep";
import { LocalSyncNoticeRepository } from "./localSyncNoticePersistence";

export type {
  ContainerContentsPersistence,
  ContainerCreateIntentRecord,
  ContainerHydrationTombstone,
  ContainerMetadataRecord,
  ContainerMoveIntentRecord,
  LocalRootDescendantReparentInput,
  StoredContainerState,
} from "./containerContentsPersistenceTypes";
export { CONTAINER_METADATA_APP_KIND } from "./dormantContainerMetadata";

import type {
  ContainerContentsPersistence,
  ContainerMetadataRecord,
  SaveContainerOptions,
  SaveContainerWithPendingUpdateOptions,
} from "./containerContentsPersistenceTypes";
import { deleteStoredContainers } from "./containerDeletionPersistence";
import {
  commitStoredHydratedContainer,
  loadStoredHeldContainerBinding,
} from "./containerHydrationPersistence";
import { containerIntentPersistence } from "./containerIntentPersistence";
import {
  commitStoredMetadataMutation,
  settleStoredMetadataPendingUpdates,
} from "./containerMetadataMutationPersistence";
import { containerMetadataPullContinuationPersistence } from "./containerMetadataPullContinuationPersistence";
import {
  getContainerMetadataScope,
  saveContainerContentsContainerRows,
  selectContainerMetadataRecord,
  selectContainersWithMetadataRecords,
  selectContainerWithMetadataRecord,
} from "./containerMetadataRows";
import { abandonStoredMoveIntentRevision } from "./containerMoveAbandonPersistence";
import { containerPendingUpdatePersistence } from "./containerPendingUpdatePersistence";
import { rebindStoredHeldContainer } from "./containerRebindPersistence";
import { containerReconcilePersistence } from "./containerReconcilePersistence";
import { isSupersededContainerBinding } from "./supersededContainerBindings";

async function saveStoredContainer(
  execSql: Parameters<ContainerContentsPersistence["saveContainer"]>[0],
  container: Parameters<ContainerContentsPersistence["saveContainer"]>[1],
  record: ContainerMetadataRecord | null,
  options?:
    | SaveContainerOptions
    | SaveContainerWithPendingUpdateOptions
    | undefined,
) {
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    const localUpdatedAt =
      options?.localUpdatedAt ?? options?.updatedAt ?? new Date().toISOString();
    const runtime = getClientSQLitePersistenceRuntime(lockedExecSql);
    const save = async (tx: ClientSQLiteTransactionScope) => {
      const saved = await saveContainerContentsContainerRows({
        committedSeedUpdateId: options?.committedSeedUpdateId,
        container,
        createIntent: options?.createIntent,
        moveIntent: options?.moveIntent,
        record,
        serverTimestamps: options?.serverTimestamps,
        tx,
        localUpdatedAt,
      });
      if (options && "pendingUpdate" in options) {
        await new DocumentRecordRepository(
          lockedExecSql,
        ).enqueueDocumentPendingUpdate(
          getContainerMetadataScope(container.id),
          options.pendingUpdate,
        );
      }
      return saved;
    };
    if (!options?.stillCurrent) {
      return runtime.transaction(save);
    }
    const outcome = await runtime.guardedTransaction(
      save,
      options.stillCurrent,
      { behavior: "immediate" },
    );
    // Guarded callers recheck the same monotonic generation immediately after
    // this await. Returning the untouched candidate keeps the long-standing
    // non-null save contract while the transaction itself remains rolled back.
    return outcome.result ?? container;
  });
}

export const sqlContainerContentsPersistence: ContainerContentsPersistence = {
  ...containerIntentPersistence,
  ...containerMetadataRevalidationPersistence,
  ...containerMetadataPullContinuationPersistence,
  commitHydratedContainer: commitStoredHydratedContainer,
  commitMetadataMutation: commitStoredMetadataMutation,
  installPeerRebase: installDocumentPeerRebase,
  settleAcceptedMetadataPendingUpdates: settleStoredMetadataPendingUpdates,
  listDormantMetadataSweepRequests,
  ...containerPendingUpdatePersistence,
  ...containerReconcilePersistence,
  claimDormantMetadataSweepAttempt,
  completeDormantMetadataSweepRequest,
  async recordLocalSyncNotice(execSql, input) {
    await new LocalSyncNoticeRepository(execSql).recordNotice(input);
  },
  async setRootLaneMembers(execSql, input) {
    const addIds = Array.from(new Set(input.addIds));
    const removeIds = Array.from(new Set(input.removeIds));
    if (addIds.length === 0 && removeIds.length === 0) return true;
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const batchSize = sqliteRowsPerStatement(1, 1);
    return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
      const runtime = getClientSQLitePersistenceRuntime(lockedExecSql);
      const outcome = await runtime.guardedTransaction(
        async (tx) => {
          for (let offset = 0; offset < addIds.length; offset += batchSize) {
            await tx
              .update(containers)
              .set({ rootLaneMember: true })
              .where(
                inArray(
                  containers.id,
                  addIds.slice(offset, offset + batchSize),
                ),
              )
              .run();
          }
          for (let offset = 0; offset < removeIds.length; offset += batchSize) {
            await tx
              .update(containers)
              .set({ rootLaneMember: false })
              .where(
                and(
                  inArray(
                    containers.id,
                    removeIds.slice(offset, offset + batchSize),
                  ),
                  isNotNull(containers.parentId),
                ),
              )
              .run();
          }
          return true;
        },
        input.stillCurrent ?? (() => true),
        { behavior: "immediate" },
      );
      return outcome.committed;
    });
  },
  async containerExists(execSql, containerId) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    const rows = await db
      .select({ id: containers.id })
      .from(containers)
      .where(eq(containers.id, containerId))
      .limit(1);
    return rows.length > 0;
  },
  async deleteContainer(execSql, containerId, options) {
    await sqlContainerContentsPersistence.deleteContainers(execSql, [
      {
        containerId,
        reason: options?.reason ?? "deleted",
        updatedAt: options?.updatedAt ?? new Date().toISOString(),
      },
    ]);
  },
  async deleteContainers(execSql, removals, options) {
    return deleteStoredContainers(execSql, removals, options);
  },
  async ensureSchema(execSql) {
    // Once ensured on this connection, skip the outer mutation lock entirely:
    // ensureSchema runs on every query path, and re-acquiring the lock just to
    // no-op would queue reads behind unrelated writes.
    await runOncePerConnection(execSql, "ensure:container-contents", () =>
      // One ensure, so a cold connection sends three DDL messages in total.
      ensureSqlTables(execSql, [
        ...containerTables,
        ...localSyncNoticeTables,
        ...documentTables,
        ...localIntentTables,
        // Metadata rows consult document purge checkpoints before writing.
        ...keyingCheckpointTables,
        ...documentContainerProjectionTables,
        ...documentProjectionTables,
        ...containerSyncWatermarkTables,
      ]),
    );
  },
  async loadHeldContainerBinding(execSql, containerId) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return loadStoredHeldContainerBinding(execSql, containerId);
  },
  async isSupersededContainerBinding(execSql, input) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return isSupersededContainerBinding(execSql, input);
  },
  async abandonMoveIntentRevision(execSql, input) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return abandonStoredMoveIntentRevision(execSql, input);
  },
  async rebindHeldContainer(execSql, input) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return rebindStoredHeldContainer(execSql, input);
  },
  async loadContainerMetadataRecord(execSql, containerId) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return selectContainerMetadataRecord(execSql, containerId);
  },
  async loadContainerHydrationTombstones(execSql) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    const rows = await db
      .select({
        containerId: containerHydrationTombstones.containerId,
        generation: containerHydrationTombstones.generation,
        reason: containerHydrationTombstones.reason,
        updatedAt: containerHydrationTombstones.updatedAt,
      })
      .from(containerHydrationTombstones)
      .where(eq(containerHydrationTombstones.cleared, false));
    return rows.flatMap((row) =>
      row.reason === "access_revoked" || row.reason === "deleted"
        ? [{ ...row, reason: row.reason }]
        : [],
    );
  },
  async loadContainers(execSql) {
    return selectContainersWithMetadataRecords(execSql);
  },
  async loadContainerMetadataState(execSql, containerId) {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    return selectContainerWithMetadataRecord(execSql, containerId);
  },
  async saveContainer(execSql, container, record, options) {
    return saveStoredContainer(execSql, container, record, options);
  },
  async saveContainerWithPendingUpdate(execSql, container, record, options) {
    return saveStoredContainer(execSql, container, record, options);
  },
  async saveContainerAndDeletePendingUpdates(
    execSql,
    container,
    record,
    pendingUpdateIds,
  ) {
    return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
      const localUpdatedAt = new Date().toISOString();
      return getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async (tx) => {
          const scope = getContainerMetadataScope(container.id);
          await settleQueuedDocumentUpdatesInTransaction(
            tx,
            scope,
            pendingUpdateIds,
          );
          const hasRemainingPendingUpdates = await hasQueuedDocumentUpdates(
            tx,
            scope,
          );
          const containerToSave = hasRemainingPendingUpdates
            ? container
            : {
                ...container,
                serverUpdatedAt: getLatestTimestamp(
                  container.serverUpdatedAt,
                  localUpdatedAt,
                ),
              };

          return saveContainerContentsContainerRows({
            container: containerToSave,
            record,
            tx,
            localUpdatedAt,
          });
        },
      );
    });
  },
};
