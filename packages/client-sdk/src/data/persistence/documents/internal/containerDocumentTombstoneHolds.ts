import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { containerDocumentTombstoneHolds } from "../../../sqlite/schema";
import { remoteResetBatches } from "../../../sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../sqlite/sqlitePersistenceRuntime";

export interface ContainerDocumentPlacementKey {
  readonly containerId: string;
  readonly documentId: string;
}

/** Keep `IN (...)` lists well under SQLite's bound-parameter limit. */
const HOLD_SQL_ID_BATCH_SIZE = 400;

function batches<T>(values: ReadonlyArray<T>): T[][] {
  const unique = Array.from(new Set(values));
  const result: T[][] = [];
  for (let index = 0; index < unique.length; index += HOLD_SQL_ID_BATCH_SIZE) {
    result.push(unique.slice(index, index + HOLD_SQL_ID_BATCH_SIZE));
  }
  return result;
}

function containerDocumentPlacementKey(
  placement: ContainerDocumentPlacementKey,
): string {
  return `${placement.documentId}\u0000${placement.containerId}`;
}
const placementKey = containerDocumentPlacementKey;

/**
 * Matches the listed (document, container) placements by primary key. An
 * empty list matches nothing: `or()` of no terms is no condition at all, and
 * a delete filtered by it would remove every row.
 */
export function placementPairsMatch(
  placements: ReadonlyArray<ContainerDocumentPlacementKey>,
  documentIdColumn: SQLiteColumn,
  containerIdColumn: SQLiteColumn,
): SQL {
  return (
    or(
      ...placements.map((placement) =>
        and(
          eq(documentIdColumn, placement.documentId),
          eq(containerIdColumn, placement.containerId),
        ),
      ),
    ) ?? sql`0`
  );
}

function uniquePlacements(
  placements: ReadonlyArray<ContainerDocumentPlacementKey>,
): ContainerDocumentPlacementKey[] {
  return Array.from(
    new Map(
      placements.map((placement) => [placementKey(placement), placement]),
    ).values(),
  );
}

export async function deleteContainerDocumentTombstoneHoldRows(
  tx: ClientSQLiteTransactionScope,
  placements: ReadonlyArray<ContainerDocumentPlacementKey>,
): Promise<void> {
  for (const batch of remoteResetBatches(uniquePlacements(placements))) {
    await tx
      .delete(containerDocumentTombstoneHolds)
      .where(
        placementPairsMatch(
          batch,
          containerDocumentTombstoneHolds.documentId,
          containerDocumentTombstoneHolds.containerId,
        ),
      )
      .run();
  }
}

/**
 * A local move takes ownership of a document's placement: the intent, not a
 * server listing, now says where it lives, so every hold that was hiding one
 * of its placements is released with the link rewrite.
 */
export async function deleteContainerDocumentTombstoneHoldsForDocuments(
  tx: ClientSQLiteTransactionScope,
  documentIds: ReadonlyArray<string>,
): Promise<void> {
  for (const batch of batches(documentIds)) {
    await tx
      .delete(containerDocumentTombstoneHolds)
      .where(inArray(containerDocumentTombstoneHolds.documentId, batch))
      .run();
  }
}

/** Holds on containers whose link rows are being removed locally. */
export async function deleteContainerDocumentTombstoneHoldsForContainers(
  tx: ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
): Promise<void> {
  for (const batch of batches(containerIds)) {
    await tx
      .delete(containerDocumentTombstoneHolds)
      .where(inArray(containerDocumentTombstoneHolds.containerId, batch))
      .run();
  }
}

/** Release the holds on placements a listing has re-asserted as linked. */
export async function deleteContainerDocumentTombstoneHoldRowsForLinks(
  tx: ClientSQLiteTransactionScope,
  links: ReadonlyArray<{
    readonly containerIds: ReadonlyArray<string>;
    readonly documentId: string;
  }>,
): Promise<void> {
  await deleteContainerDocumentTombstoneHoldRows(
    tx,
    links.flatMap((link) =>
      link.containerIds.map((containerId) => ({
        containerId,
        documentId: link.documentId,
      })),
    ),
  );
}
