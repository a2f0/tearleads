import { clearRemoteResetPrincipalRows } from "../../data/persistence/principalPolicy/principalPolicyRemoteReset";
import { deleteVerifiedManifestBundlesForOrganization } from "../../data/persistence/verifiedManifestBundlePersistence";
import { clientSqlTables } from "../../data/sqlite/schema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../data/sqlite/sqlSchema";
import { ensureSqlTables } from "../../data/sqlite/sqlTableSchema";
import {
  clearContainerRowsForRemoteReset,
  clearDocumentPlacementsForRemoteReset,
  clearDormantContainerMetadataForRemoteReset,
  clearRemoteResetSyncCursors,
  clearVerifiedSessionRolesForRemoteReset,
  findExistingReplacementContainerIds,
  queueContainerCreatesForRemoteReset,
  resetContainerServerIdentity,
} from "../container-contents/remoteReset/containerRemoteReset";
import {
  buildResetPlans,
  clearDocumentDiscoveryEvidenceOnRemoteReset,
  clearDocumentRowsForRemoteReset,
  mergePreHydratedReplacementDocuments,
  queueAttachmentReuploadsForRemoteReset,
  queueDocumentRepublishForRemoteReset,
  resetDocumentServerIdentity,
} from "../documents/remoteReset/documentRemoteReset";
import {
  clearOrganizationReadModelsForRemoteReset,
  runOrganizationPresentationReset,
} from "../organizations/readModel/organizationRemoteReset";
import {
  buildPurgeReplacementIdMaps,
  type PurgeReplacementIdMaps,
} from "./purgeReplacementIds";
import {
  type RemoteResetInput,
  type RemoteSyncStateSnapshot,
  readRemoteSyncStateSnapshot,
} from "./remoteResetScope";

export type {
  RemoteResetInput,
  RemoteResetReplacement,
} from "./remoteResetScope";

export interface ClearRemoteSyncStateResult {
  readonly clearedContainerCreateIntentCount: number;
  readonly clearedContainerMoveIntentCount: number;
  readonly clearedDocumentMoveIntentCount: number;
  readonly clearedPrincipalPolicyCount: number;
  readonly clearedSyncCursorCount: number;
  readonly queuedAttachmentUploadCount: number;
  readonly queuedContainerCreateCount: number;
  readonly queuedDocumentUpdateCount: number;
  readonly resetContainerCount: number;
  readonly resetDocumentCount: number;
}

async function clearDerivedRemoteTablesInTransaction(input: {
  organizationId: string;
  plans: Awaited<ReturnType<typeof buildResetPlans>>;
  snapshot: RemoteSyncStateSnapshot;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { organizationId, plans, snapshot, tx } = input;
  // Forget what the server told this device about the organization.
  await clearOrganizationReadModelsForRemoteReset(tx, organizationId);
  await clearDormantContainerMetadataForRemoteReset(tx, organizationId);
  await clearVerifiedSessionRolesForRemoteReset(tx, organizationId);
  await deleteVerifiedManifestBundlesForOrganization(tx, organizationId);
  await clearDocumentDiscoveryEvidenceOnRemoteReset(tx, {
    containerIds: snapshot.containerIds,
    documentIds: snapshot.oldDocumentIds,
  });
  await clearRemoteResetPrincipalRows({ organizationId, snapshot, tx });
  await clearContainerRowsForRemoteReset({
    containerIds: snapshot.containerIds,
    tx,
  });
  await clearDocumentPlacementsForRemoteReset({
    documentLocalIds: snapshot.documentLocalIds,
    oldDocumentIds: snapshot.oldDocumentIds,
    tx,
  });
  await clearDocumentRowsForRemoteReset({
    attachmentUploads: plans.attachmentUploads,
    documentLocalIds: snapshot.documentLocalIds,
    documentRows: snapshot.documentRows,
    oldDocumentIds: snapshot.oldDocumentIds,
    tx,
  });
  await clearRemoteResetSyncCursors({
    containerIds: snapshot.containerIds,
    tx,
  });
}

// Each subsystem resets its own tables; this runs their steps in one
// transaction. Steps on different tables are independent, and each subsystem
// clears its rows before it queues new ones.
async function clearRemoteSyncStateInTransaction(input: {
  lockedExecSql: ExecSql;
  plans: Awaited<ReturnType<typeof buildResetPlans>>;
  replacementIds?: PurgeReplacementIdMaps | undefined;
  reset: RemoteResetInput;
  snapshot: RemoteSyncStateSnapshot;
  tx: ClientSQLiteTransactionScope;
}): Promise<ClearRemoteSyncStateResult> {
  const now = new Date().toISOString();
  const { lockedExecSql, plans, replacementIds, reset, snapshot, tx } = input;
  const { organizationId } = reset;

  await clearDerivedRemoteTablesInTransaction({
    organizationId,
    plans,
    snapshot,
    tx,
  });

  // When a second owner device already hydrated part of the replacement
  // organization before running local purge recovery, fold its old rows into
  // the already-hydrated replacement rows instead of colliding on ids.
  const existingReplacementContainerIds =
    reset.replacement && replacementIds && replacementIds.containerIds.size > 0
      ? await findExistingReplacementContainerIds({
          replacementOrganizationId: reset.replacement.organizationId,
          targetIds: [...replacementIds.containerIds.values()],
          tx,
        })
      : undefined;
  const mergedDocumentTargets =
    reset.replacement &&
    replacementIds &&
    replacementIds.documentRecoveryIds.size > 0
      ? await mergePreHydratedReplacementDocuments({
          documentRecoveryIds: replacementIds.documentRecoveryIds,
          lockedExecSql,
          now,
          replacementOrganizationId: reset.replacement.organizationId,
          tx,
        })
      : undefined;

  // Strip server identity from the rows the device keeps.
  const mergedContainerMetadata = await resetDocumentServerIdentity({
    documentLocalIds: snapshot.documentLocalIds,
    documentProjectionContainers: snapshot.documentProjectionContainers,
    documentRows: snapshot.documentRows,
    existingReplacementContainerIds,
    mergedDocumentTargets,
    now,
    organizationId: reset.replacement?.organizationId ?? organizationId,
    replacementIds,
    tx,
  });
  await resetContainerServerIdentity({
    containerIds: snapshot.containerIds,
    containerRows: snapshot.containerRows,
    existingReplacementContainerIds,
    mergedContainerMetadata,
    now,
    replacementContainerIds: replacementIds?.containerIds,
    reset,
    tx,
  });

  // Queue the local content to be published again.
  await queueDocumentRepublishForRemoteReset({
    documentUpdates: plans.documentUpdates,
    mergedDocumentTargets,
    now,
    replacementContainerIds: replacementIds?.containerIds,
    tx,
  });
  const queuedContainerCreateCount = await queueContainerCreatesForRemoteReset({
    containerRows: snapshot.containerRows,
    existingReplacementContainerIds,
    now,
    replacementContainerIds: replacementIds?.containerIds,
    reset,
    tx,
  });
  await queueAttachmentReuploadsForRemoteReset({
    attachmentUploads: plans.attachmentUploads,
    mergedDocumentTargets,
    now,
    tx,
  });
  return {
    clearedContainerCreateIntentCount:
      snapshot.clearedContainerCreateIntentCount,
    clearedContainerMoveIntentCount: snapshot.clearedContainerMoveIntentCount,
    clearedDocumentMoveIntentCount: snapshot.clearedDocumentMoveIntentCount,
    clearedPrincipalPolicyCount: snapshot.clearedPrincipalPolicyCount,
    clearedSyncCursorCount: snapshot.clearedSyncCursorCount,
    queuedAttachmentUploadCount: plans.attachmentUploads.length,
    queuedContainerCreateCount,
    queuedDocumentUpdateCount: plans.documentUpdates.length,
    resetContainerCount: snapshot.containerRows.length,
    resetDocumentCount: snapshot.documentRows.length,
  };
}

export async function clearRemoteSyncState(
  execSql: ExecSql,
  reset: RemoteResetInput,
  canCommit?: (() => boolean) | undefined,
): Promise<ClearRemoteSyncStateResult> {
  return runOrganizationPresentationReset(
    execSql,
    reset.organizationId,
    async () =>
      runSerializedSqlMutation(execSql, async (lockedExecSql) => {
        await ensureSqlTables(lockedExecSql, clientSqlTables);
        const runtime = getClientSQLitePersistenceRuntime(lockedExecSql);
        const resetInTransaction = async (tx: ClientSQLiteTransactionScope) => {
          if (canCommit && !canCommit()) {
            throw new Error(
              "Remote sync reset aborted: session identity changed",
            );
          }
          const snapshot = await readRemoteSyncStateSnapshot(
            tx,
            reset.organizationId,
          );
          const plans = await buildResetPlans(tx, snapshot.documentRows);
          const replacementIds = reset.replacement
            ? await buildPurgeReplacementIdMaps({
                containerIds: snapshot.containerIds,
                documentRows: snapshot.documentRows,
                replacement: reset.replacement,
              })
            : undefined;
          return clearRemoteSyncStateInTransaction({
            lockedExecSql,
            plans,
            replacementIds,
            reset,
            snapshot,
            tx,
          });
        };
        if (!canCommit) {
          return runtime.transaction(resetInTransaction);
        }
        const outcome = await runtime.guardedTransaction(
          resetInTransaction,
          canCommit,
        );
        if (!outcome.committed || !outcome.result) {
          throw new Error(
            "Remote sync reset aborted: session identity changed",
          );
        }
        return outcome.result;
      }),
  );
}
