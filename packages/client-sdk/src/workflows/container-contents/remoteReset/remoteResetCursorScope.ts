import { and, eq, inArray, or } from "drizzle-orm";
import { containerSyncWatermarks } from "../../../data/sqlite/schema/containerSyncWatermarkSchema";
import { remoteResetBatches } from "../../../data/sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";

const CONTAINER_ID_LANES = [
  "container_documents",
  "container_restoration",
  "container_quarantine_parent",
];
const CONTAINER_PARENT_LANE = "container_parent";
// The API root feed lists every accessible organization. Its one cursor must
// reset on any organization's purge; child feeds use globally unique IDs.
const ROOT_LANE_ID = "root";
const PARENT_LANE_PREFIX = "parent:";

interface SyncCursorRow {
  readonly laneId: string;
  readonly laneKind: string;
}

export function isRemoteResetSyncCursor(input: {
  containerIds: ReadonlySet<string>;
  row: SyncCursorRow;
}): boolean {
  if (CONTAINER_ID_LANES.includes(input.row.laneKind)) {
    return input.containerIds.has(input.row.laneId);
  }
  if (input.row.laneKind !== CONTAINER_PARENT_LANE) return false;
  if (input.row.laneId === ROOT_LANE_ID) return true;
  return (
    input.row.laneId.startsWith(PARENT_LANE_PREFIX) &&
    input.containerIds.has(input.row.laneId.slice(PARENT_LANE_PREFIX.length))
  );
}

export async function clearRemoteResetSyncCursors(input: {
  containerIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  // One row per lane holds both the cursor and its freshness marker.
  const table = containerSyncWatermarks;
  await input.tx
    .delete(table)
    .where(
      and(
        eq(table.laneKind, CONTAINER_PARENT_LANE),
        eq(table.laneId, ROOT_LANE_ID),
      ),
    )
    .run();
  for (const containerBatch of remoteResetBatches(input.containerIds)) {
    const parentLaneIds = containerBatch.map(
      (containerId) => `${PARENT_LANE_PREFIX}${containerId}`,
    );
    await input.tx
      .delete(table)
      .where(
        or(
          and(
            eq(table.laneKind, CONTAINER_PARENT_LANE),
            inArray(table.laneId, parentLaneIds),
          ),
          and(
            inArray(table.laneKind, CONTAINER_ID_LANES),
            inArray(table.laneId, containerBatch),
          ),
        ),
      )
      .run();
  }
}
