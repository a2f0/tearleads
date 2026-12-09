import { and, asc, eq, inArray } from "drizzle-orm";
import {
  NO_CREATE_INTENT_HOLD,
  serializeCreateIntentHold,
  transitionCreateIntentHold,
} from "../../containers/shared/createIntentHoldMachine";
import {
  containers,
  inContainerIntentLanes,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import {
  documentContainerProjection,
  documentProjection,
} from "../../sqlite/schema/documentProjectionSchema";
import { sqliteRowsPerStatement } from "../../sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import { deleteContainerDocumentTombstoneHoldsForContainers } from "../documents/containerDocumentTombstoneHoldsPersistence";
import { createDocumentProjectionContainerUpdater } from "../documents/documentProjectionContainers";
import { getLatestTimestamp } from "../latestTimestamp";
import type {
  ContainerRemoval,
  LocalRootDescendantReparentInput,
} from "./containerContentsPersistenceTypes";
import { containerRemovalBatches } from "./containerRemovalBatches";
import { deleteContainerWatermarksInTransaction } from "./containerSyncWatermarkPersistence";
import { deleteContainerMetadataDocumentRowsInTransaction } from "./dormantContainerMetadata";

// The containers being removed still exist when repair runs (deletion follows
// it). Capture their org attribution so a detached document's pending writes
// keep a resolvable organization id after the join source is gone — e.g. when
// access to a shared org is revoked mid-sync.
async function loadOrganizationIdsForContainers(
  tx: ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
): Promise<Map<string, string>> {
  const rows = await tx
    .select({
      id: containers.id,
      organizationId: containers.organizationId,
    })
    .from(containers)
    .where(inArray(containers.id, containerIds));
  const organizationIdByContainerId = new Map<string, string>();
  for (const container of rows) {
    if (container.id && container.organizationId) {
      organizationIdByContainerId.set(container.id, container.organizationId);
    }
  }
  return organizationIdByContainerId;
}

// One removed container can hold any number of documents, so their ids are
// read back in batches that fit SQLite's bind budget.
const DOCUMENT_ID_BATCH_SIZE = sqliteRowsPerStatement(1);

// A document unlinked from a removed container may keep other live links; its
// projection then re-homes to the first remaining link (deterministic order)
// instead of dropping to null.
async function loadFirstRemainingContainerIdByDocumentId(
  tx: ClientSQLiteTransactionScope,
  documentIds: ReadonlyArray<string>,
): Promise<Map<string, string>> {
  const firstRemainingContainerIdByDocumentId = new Map<string, string>();
  for (
    let index = 0;
    index < documentIds.length;
    index += DOCUMENT_ID_BATCH_SIZE
  ) {
    // A document's links all fall in its own batch, so the first per
    // document is still the lowest container id.
    const remainingLinks = await tx
      .select({
        containerId: documentContainerProjection.containerId,
        documentId: documentContainerProjection.documentId,
      })
      .from(documentContainerProjection)
      .where(
        inArray(
          documentContainerProjection.documentId,
          documentIds.slice(index, index + DOCUMENT_ID_BATCH_SIZE),
        ),
      )
      .orderBy(
        asc(documentContainerProjection.documentId),
        asc(documentContainerProjection.containerId),
      );
    for (const link of remainingLinks) {
      if (!firstRemainingContainerIdByDocumentId.has(link.documentId)) {
        firstRemainingContainerIdByDocumentId.set(
          link.documentId,
          link.containerId,
        );
      }
    }
  }
  return firstRemainingContainerIdByDocumentId;
}

async function loadRemovalProjection(
  tx: ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
) {
  const selectedRows: Array<{
    containerId: string | null;
    documentId: string | null;
    localId: string | null;
    updatedAt: string;
  }> = [];
  const organizationIdByContainerId = new Map<string, string>();
  for (const batch of containerRemovalBatches(containerIds)) {
    // A bounded container batch can still select unbounded document rows.
    for (const row of await tx
      .select({
        containerId: documentProjection.containerId,
        documentId: documentProjection.documentId,
        localId: documentProjection.localId,
        updatedAt: documentProjection.updatedAt,
      })
      .from(documentProjection)
      .where(inArray(documentProjection.containerId, batch))) {
      selectedRows.push(row);
    }

    for (const [id, organizationId] of await loadOrganizationIdsForContainers(
      tx,
      batch,
    )) {
      organizationIdByContainerId.set(id, organizationId);
    }
  }
  return { selectedRows, organizationIdByContainerId };
}

export async function repairDocumentsForRemovedContainersInTransaction(input: {
  removals: ReadonlyArray<ContainerRemoval>;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { tx } = input;
  const updatedAtByContainerId = new Map(
    input.removals.map((removal) => [removal.containerId, removal.updatedAt]),
  );
  const containerIds = Array.from(updatedAtByContainerId.keys());
  if (containerIds.length === 0) {
    return;
  }

  {
    const { selectedRows, organizationIdByContainerId } =
      await loadRemovalProjection(tx, containerIds);
    for (const batch of containerRemovalBatches(containerIds)) {
      await tx
        .delete(documentContainerProjection)
        .where(inArray(documentContainerProjection.containerId, batch))
        .run();
      await deleteContainerDocumentTombstoneHoldsForContainers(tx, batch);
    }

    const documentIds = Array.from(
      new Set(
        selectedRows.flatMap((row) => (row.documentId ? [row.documentId] : [])),
      ),
    );
    const firstRemainingContainerIdByDocumentId =
      await loadFirstRemainingContainerIdByDocumentId(tx, documentIds);

    const setProjectionContainer = createDocumentProjectionContainerUpdater(tx);
    for (const row of selectedRows) {
      if (!row.localId) {
        continue;
      }

      const removedOrganizationId = row.containerId
        ? organizationIdByContainerId.get(row.containerId)
        : undefined;
      await setProjectionContainer(row.localId, {
        containerId: row.documentId
          ? (firstRemainingContainerIdByDocumentId.get(row.documentId) ?? null)
          : null,
        organizationId: removedOrganizationId,
        updatedAt: getLatestTimestamp(
          row.updatedAt,
          row.containerId
            ? (updatedAtByContainerId.get(row.containerId) ?? row.updatedAt)
            : row.updatedAt,
        ),
      });
    }
  }
}

export async function updateReparentedDescendantContainers(input: {
  descendantReparents: ReadonlyArray<LocalRootDescendantReparentInput>;
  remoteOrganizationId: string;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}): Promise<void> {
  const { descendantReparents, remoteOrganizationId, tx, updatedAt } = input;
  const descendantIds = Array.from(
    new Set(descendantReparents.map((reparent) => reparent.containerId)),
  );
  if (descendantIds.length === 0) {
    return;
  }

  await tx
    .update(containers)
    .set({
      organizationId: remoteOrganizationId,
      localUpdatedAt: updatedAt,
    })
    .where(inArray(containers.id, descendantIds))
    .run();

  for (const reparent of descendantReparents) {
    await tx
      .update(containers)
      .set({ parentId: reparent.parentContainerId })
      .where(eq(containers.id, reparent.containerId))
      .run();

    if (reparent.updateCreateIntent && reparent.parentContainerId) {
      const { holdKind, holdSince } = serializeCreateIntentHold(
        reparent.awaitParentListing
          ? transitionCreateIntentHold(NO_CREATE_INTENT_HOLD, {
              since: updatedAt,
              type: "rehomedSystemSlot",
            })
          : NO_CREATE_INTENT_HOLD,
      );
      // Only re-home an existing queued create intent (matching container.move
      // below and reparentLocalContainerChildren): never fabricate one for a
      // deferred (`deferRemoteSync: true`) local-only container, which has no
      // queued metadata update and waits for explicit promotion. Non-deferred
      // offline creates write their create intent atomically with the container.
      await tx
        .update(localIntents)
        .set({
          failureCode: null,
          holdKind,
          holdSince,
          id: crypto.randomUUID(),
          lastAttemptedAt: null,
          lastError: null,
          remoteContainerId: null,
          remoteMetadataAccessStateHash: null,
          remoteMetadataDocumentId: null,
          syncStatus: "pending",
          targetContainerId: reparent.parentContainerId,
          updatedAt,
        })
        .where(
          and(
            inLocalIntentLane(LOCAL_INTENT_LANES.containerCreate),
            eq(localIntents.subjectId, reparent.containerId),
          ),
        )
        .run();
    }

    if (reparent.parentContainerId) {
      await tx
        .update(localIntents)
        .set({
          failureCode: null,
          id: crypto.randomUUID(),
          lastError: null,
          targetContainerId: reparent.parentContainerId,
          syncStatus: "pending",
          updatedAt,
        })
        .where(
          and(
            inLocalIntentLane(LOCAL_INTENT_LANES.containerMove),
            eq(localIntents.subjectId, reparent.containerId),
          ),
        )
        .run();
    }
  }
}

export async function reparentLocalContainerChildren(input: {
  fromContainerId: string;
  remoteOrganizationId: string;
  toContainerId: string;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}): Promise<void> {
  const {
    fromContainerId,
    remoteOrganizationId,
    toContainerId,
    tx,
    updatedAt,
  } = input;
  await tx
    .update(containers)
    .set({
      organizationId: remoteOrganizationId,
      parentId: toContainerId,
      localUpdatedAt: updatedAt,
    })
    .where(eq(containers.parentId, fromContainerId))
    .run();
  const createLane = inLocalIntentLane(LOCAL_INTENT_LANES.containerCreate);
  const createIntentRows = await tx
    .select({
      containerId: localIntents.subjectId,
      failureCode: localIntents.failureCode,
    })
    .from(localIntents)
    .where(and(createLane, eq(localIntents.targetContainerId, fromContainerId)))
    .all();
  for (const intent of createIntentRows) {
    const keepForeignPark = intent.failureCode === "foreign_container_create";
    await tx
      .update(localIntents)
      .set({
        ...(keepForeignPark ? {} : { failureCode: null, lastError: null }),
        holdKind: null,
        holdSince: null,
        id: crypto.randomUUID(),
        targetContainerId: toContainerId,
        updatedAt,
      })
      .where(and(createLane, eq(localIntents.subjectId, intent.containerId)))
      .run();
  }
  const moveLane = inLocalIntentLane(LOCAL_INTENT_LANES.containerMove);
  const moveIntentRows = await tx
    .select({ containerId: localIntents.subjectId })
    .from(localIntents)
    .where(and(moveLane, eq(localIntents.targetContainerId, fromContainerId)))
    .all();
  for (const intent of moveIntentRows) {
    await tx
      .update(localIntents)
      .set({
        failureCode: null,
        id: crypto.randomUUID(),
        lastError: null,
        targetContainerId: toContainerId,
        syncStatus: "pending",
        updatedAt,
      })
      .where(and(moveLane, eq(localIntents.subjectId, intent.containerId)))
      .run();
  }
}

export async function deleteLocalContainerRows(input: {
  containerId: string;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { containerId, tx } = input;
  await tx
    .delete(localIntents)
    .where(
      and(inContainerIntentLanes(), eq(localIntents.subjectId, containerId)),
    )
    .run();
  await tx.delete(containers).where(eq(containers.id, containerId)).run();
  await deleteContainerMetadataDocumentRowsInTransaction(tx, [containerId]);
  await deleteContainerWatermarksInTransaction(tx, [containerId]);
}
