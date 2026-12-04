import { and, eq, inArray } from "drizzle-orm";
import {
  deleteDocumentPlacementRowsByContainerIds,
  deleteDocumentPlacementRowsByDocumentIds,
} from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { recordSupersededContainerBindingsInTransaction } from "../../../data/persistence/container-contents/supersededContainerBindings";
import {
  containerHydrationTombstones,
  containers,
  dormantContainerMetadata,
  dormantMetadataSweepRequests,
  inContainerIntentLanes,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
  verifiedSessionRoots,
} from "../../../data/sqlite/schema";
import { containerSyncWatermarks } from "../../../data/sqlite/schema/containerSyncWatermarkSchema";
import { documentIntentLinkTargets } from "../../../data/sqlite/schema/documentPlacementIntentSchema";
import { documentContainerProjection } from "../../../data/sqlite/schema/documentProjectionSchema";
import { remoteResetBatches } from "../../../data/sqlite/sqliteBindBudget";
import {
  afterClientSQLiteScopeCommit,
  type ClientSQLiteTransactionScope,
} from "../../../data/sqlite/sqlitePersistenceRuntime";
import { clearSessionRolesForOrganization } from "../remoteHydration/destination/destinationRoleCache";
import { sqlCaseText } from "./containerRemoteResetRemap";
import { isRemoteResetSyncCursor } from "./remoteResetCursorScope";

// Container Contents' part of a remote reset. The sync remote reset calls these
// in one transaction: it forgets the organization's server state, strips server
// identity from the folders it keeps, and queues them to be created again.
export { findExistingReplacementContainerIds } from "./containerRemoteResetRemap";
export { clearRemoteResetSyncCursors } from "./remoteResetCursorScope";

const CONTAINER_CREATE_INTENT_TYPE = "container.create";

export interface ContainerRemoteReset {
  readonly organizationId: string;
  readonly replacement?:
    | {
        readonly idDerivationSecret: Uint8Array;
        readonly organizationId: string;
        readonly rootContainerId: string;
      }
    | undefined;
}

export interface ResetContainerRow {
  readonly id: string;
  readonly parentId: string | null;
}

/** The organization's live folders, plus the ids of its dormant ones. */
export async function loadContainerResetScope(
  tx: ClientSQLiteTransactionScope,
  organizationId: string,
): Promise<{
  containerIds: string[];
  containerRows: ResetContainerRow[];
}> {
  const liveContainerRows = (
    await tx
      .select({ id: containers.id, parentId: containers.parentId })
      .from(containers)
      .where(eq(containers.organizationId, organizationId))
  ).flatMap((row) => (row.id ? [{ id: row.id, parentId: row.parentId }] : []));
  const dormantContainerRows = await tx
    .select({ id: dormantContainerMetadata.containerId })
    .from(dormantContainerMetadata)
    .where(eq(dormantContainerMetadata.organizationId, organizationId));
  const containerRows = liveContainerRows;
  return {
    containerIds: [
      ...new Set([
        ...containerRows.map((row) => row.id),
        ...dormantContainerRows.map((row) => row.id),
      ]),
    ],
    containerRows,
  };
}

/** Every document placement, which decides the documents a reset covers. */
export function listDocumentPlacementRows(tx: ClientSQLiteTransactionScope) {
  return tx.select().from(documentContainerProjection);
}

/** Counts the queued folder and document move intents a reset clears. */
export async function countContainerResetIntents(input: {
  containerIds: readonly string[];
  documentLocalIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<{
  clearedContainerCreateIntentCount: number;
  clearedContainerMoveIntentCount: number;
  clearedDocumentMoveIntentCount: number;
}> {
  const containerIdSet = new Set(input.containerIds);
  const documentLocalIdSet = new Set(input.documentLocalIds);
  const intents = await input.tx
    .select({
      lane: localIntents.lane,
      localId: localIntents.localId,
      subjectId: localIntents.subjectId,
    })
    .from(localIntents);
  const containerIntentCount = (lane: string) =>
    intents.filter(
      (row) => row.lane === lane && containerIdSet.has(row.subjectId),
    ).length;
  return {
    clearedContainerCreateIntentCount: containerIntentCount(
      LOCAL_INTENT_LANES.containerCreate,
    ),
    clearedContainerMoveIntentCount: containerIntentCount(
      LOCAL_INTENT_LANES.containerMove,
    ),
    clearedDocumentMoveIntentCount: intents.filter(
      (row) =>
        row.lane === LOCAL_INTENT_LANES.documentPlacement &&
        row.localId !== null &&
        documentLocalIdSet.has(row.localId),
    ).length,
  };
}

/** Counts the sync cursors `clearRemoteResetSyncCursors` deletes. */
export async function countRemoteResetSyncCursors(input: {
  containerIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<number> {
  const scopedContainerIds = new Set(input.containerIds);
  const syncLanes = await input.tx.select().from(containerSyncWatermarks);
  return syncLanes.filter((row) =>
    isRemoteResetSyncCursor({
      containerIds: scopedContainerIds,
      row,
    }),
  ).length;
}

export async function clearDormantContainerMetadataForRemoteReset(
  tx: ClientSQLiteTransactionScope,
  organizationId: string,
): Promise<void> {
  for (const table of [
    dormantContainerMetadata,
    dormantMetadataSweepRequests,
  ] as const) {
    await tx
      .delete(table)
      .where(eq(table.organizationId, organizationId))
      .run();
  }
}

/**
 * Deletes durable verified session roles for the reset organization and
 * schedules the in-memory reset-epoch bump and cache purge to run on commit
 * before the SQLite mutation lock releases.
 */
export async function clearVerifiedSessionRolesForRemoteReset(
  tx: ClientSQLiteTransactionScope,
  organizationId: string,
): Promise<void> {
  await tx
    .delete(verifiedSessionRoots)
    .where(eq(verifiedSessionRoots.organizationId, organizationId))
    .run();
  afterClientSQLiteScopeCommit(tx, (canonicalExecSql) => {
    clearSessionRolesForOrganization(canonicalExecSql, organizationId);
  });
}

/** Clears the folders' placements, queued intents, and hydration tombstones. */
export async function clearContainerRowsForRemoteReset(input: {
  containerIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  for (const containerBatch of remoteResetBatches(input.containerIds)) {
    await deleteDocumentPlacementRowsByContainerIds(input.tx, containerBatch);
    await input.tx
      .delete(localIntents)
      .where(
        and(
          inContainerIntentLanes(),
          inArray(localIntents.subjectId, containerBatch),
        ),
      )
      .run();
    await input.tx
      .delete(containerHydrationTombstones)
      .where(inArray(containerHydrationTombstones.containerId, containerBatch))
      .run();
  }
}

/** Clears the documents' placements and their queued placement intents. */
export async function clearDocumentPlacementsForRemoteReset(input: {
  documentLocalIds: readonly string[];
  oldDocumentIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { tx } = input;
  for (const documentIdBatch of remoteResetBatches(input.oldDocumentIds)) {
    await deleteDocumentPlacementRowsByDocumentIds(tx, documentIdBatch);
  }
  for (const localIdBatch of remoteResetBatches(input.documentLocalIds)) {
    const placementIntents = and(
      inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement),
      inArray(localIntents.localId, localIdBatch),
    );
    await tx
      .delete(documentIntentLinkTargets)
      .where(
        inArray(
          documentIntentLinkTargets.intentId,
          tx
            .select({ id: localIntents.id })
            .from(localIntents)
            .where(placementIntents),
        ),
      )
      .run();
    await tx.delete(localIntents).where(placementIntents).run();
  }
}

interface ContainerMetadataProjectionPatch {
  readonly icon?: string | null | undefined;
  readonly name?: string | undefined;
}

async function applyMergedContainerMetadata(input: {
  mergedContainerMetadata:
    | ReadonlyMap<string, ContainerMetadataProjectionPatch>
    | undefined;
  now: string;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  if (!input.mergedContainerMetadata) return;
  for (const [containerId, projection] of input.mergedContainerMetadata) {
    if (projection.name === undefined && projection.icon === undefined) {
      continue;
    }
    await input.tx
      .update(containers)
      .set({
        ...(projection.name !== undefined
          ? { displayName: projection.name }
          : {}),
        ...(projection.icon !== undefined ? { icon: projection.icon } : {}),
        localUpdatedAt: input.now,
      })
      .where(eq(containers.id, containerId))
      .run();
  }
}

async function remapContainersForReplacement(input: {
  containerRows: readonly ResetContainerRow[];
  existingIds: ReadonlySet<string> | undefined;
  now: string;
  replacement: NonNullable<ContainerRemoteReset["replacement"]>;
  replacementContainerIds: ReadonlyMap<string, string>;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { existingIds, now, replacement, replacementContainerIds, tx } = input;
  const mergedOldIds: string[] = [];
  const remappedRows: ResetContainerRow[] = [];
  for (const row of input.containerRows) {
    const targetId = replacementContainerIds.get(row.id) ?? row.id;
    if (existingIds?.has(targetId)) mergedOldIds.push(row.id);
    else remappedRows.push(row);
  }
  for (const mergedBatch of remoteResetBatches(mergedOldIds)) {
    await tx
      .delete(containers)
      .where(inArray(containers.id, mergedBatch))
      .run();
  }
  // One update per batch: SQLite evaluates every SET expression against the
  // pre-update row, so both `id` and `parent_id` remap cleanly in place.
  for (const rowBatch of remoteResetBatches(remappedRows)) {
    const idEntries = rowBatch.map(
      (row) => [row.id, replacementContainerIds.get(row.id) ?? row.id] as const,
    );
    const parentEntries = rowBatch.map((row) => {
      const nextParentId =
        row.parentId === null
          ? replacement.rootContainerId
          : (replacementContainerIds.get(row.parentId) ?? row.parentId);
      return [row.id, nextParentId] as const;
    });
    await tx
      .update(containers)
      .set({
        id: sqlCaseText(containers.id, idEntries),
        metadataDocumentId: null,
        organizationId: replacement.organizationId,
        parentId: sqlCaseText(containers.id, parentEntries),
        systemSlot: null,
        serverCreatedAt: null,
        serverUpdatedAt: null,
        localUpdatedAt: now,
      })
      .where(
        inArray(
          containers.id,
          rowBatch.map((row) => row.id),
        ),
      )
      .run();
  }
}

/**
 * Drops the folders' server timestamps and metadata document, and moves them
 * to the replacement organization under freshly derived replacement ids when
 * there is one.
 */
export async function resetContainerServerIdentity(input: {
  containerIds: readonly string[];
  containerRows: readonly ResetContainerRow[];
  existingReplacementContainerIds?: ReadonlySet<string> | undefined;
  mergedContainerMetadata?:
    | ReadonlyMap<string, ContainerMetadataProjectionPatch>
    | undefined;
  now: string;
  replacementContainerIds?: ReadonlyMap<string, string> | undefined;
  reset: ContainerRemoteReset;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { now, reset, tx } = input;
  const replacement = reset.replacement;
  const replacementContainerIds = replacement
    ? input.replacementContainerIds
    : undefined;
  // The purged organization can never bind these folders again on this device.
  for (const containerIds of replacement
    ? remoteResetBatches(input.containerIds)
    : []) {
    await recordSupersededContainerBindingsInTransaction(tx, {
      containerIds,
      organizationId: reset.organizationId,
      supersededAt: now,
    });
  }
  if (!replacement || !replacementContainerIds) {
    for (const rowBatch of remoteResetBatches(input.containerRows)) {
      await tx
        .update(containers)
        .set({
          metadataDocumentId: null,
          organizationId: reset.organizationId,
          serverCreatedAt: null,
          serverUpdatedAt: null,
          localUpdatedAt: now,
        })
        .where(
          inArray(
            containers.id,
            rowBatch.map((row) => row.id),
          ),
        )
        .run();
    }
    return;
  }
  await remapContainersForReplacement({
    containerRows: input.containerRows,
    existingIds: input.existingReplacementContainerIds,
    now,
    replacement,
    replacementContainerIds,
    tx,
  });
  await applyMergedContainerMetadata({
    mergedContainerMetadata: input.mergedContainerMetadata,
    now,
    tx,
  });
}

/** Queues a create for every kept folder that has a parent to create it in. */
export async function queueContainerCreatesForRemoteReset(input: {
  containerRows: readonly ResetContainerRow[];
  existingReplacementContainerIds?: ReadonlySet<string> | undefined;
  now: string;
  replacementContainerIds?: ReadonlyMap<string, string> | undefined;
  reset: ContainerRemoteReset;
  tx: ClientSQLiteTransactionScope;
}): Promise<number> {
  const replacement = input.reset.replacement;
  const replacementContainerIds = replacement
    ? input.replacementContainerIds
    : undefined;
  const existingIds = input.existingReplacementContainerIds;
  const rows = input.containerRows.flatMap((row) => {
    const id = replacementContainerIds?.get(row.id) ?? row.id;
    if (existingIds?.has(id)) return [];
    const parentId =
      row.parentId === null
        ? (replacement?.rootContainerId ?? null)
        : (replacementContainerIds?.get(row.parentId) ?? row.parentId);
    return parentId ? [{ id, parentId }] : [];
  });
  if (rows.length === 0) return 0;
  for (const rowBatch of remoteResetBatches(rows)) {
    await input.tx
      .insert(localIntents)
      .values(
        rowBatch.map((row) => ({
          id: crypto.randomUUID(),
          lane: LOCAL_INTENT_LANES.containerCreate,
          subjectId: row.id,
          targetContainerId: row.parentId,
          intentType: CONTAINER_CREATE_INTENT_TYPE,
          syncStatus: "pending" as const,
          remoteContainerId: null,
          remoteMetadataAccessStateHash: null,
          remoteMetadataDocumentId: null,
          lastError: null,
          createdAt: input.now,
          updatedAt: input.now,
        })),
      )
      .run();
  }
  return rows.length;
}
