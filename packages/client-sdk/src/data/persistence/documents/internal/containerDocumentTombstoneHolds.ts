import { and, eq, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

export interface ContainerDocumentPlacementKey {
  readonly containerId: string;
  readonly documentId: string;
}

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
