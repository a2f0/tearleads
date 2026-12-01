import type { SyncWatermark } from "@tearleads/validators/response";
import { eq, getTableColumns, sql } from "drizzle-orm";
import {
  containers,
  containerTableSchemas,
} from "../../sqlite/schema/containerSchema";
import {
  containerSyncWatermarks,
  containerSyncWatermarkTables,
} from "../../sqlite/schema/containerSyncWatermarkSchema";
import { sqliteRowsPerStatement } from "../../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteDatabase,
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";

export interface ContainerSyncLaneFetchShape<TLane> {
  readonly fetch: {
    readonly checked: boolean;
    readonly watermark: SyncWatermark | null;
  };
  readonly lane: TLane;
}

const CONTAINER_SYNC_WATERMARK_COLUMNS = Object.keys(
  getTableColumns(containerSyncWatermarks),
);
const WATERMARK_INSERT_BATCH_SIZE = sqliteRowsPerStatement(7);

/**
 * `row`, selected from the stored container its lane id names, so that a
 * container this device does not store gets no row: a listing in flight
 * across the container's delete would otherwise write one after the cascade
 * removed it.
 */
function storedContainerLaneRow(
  db: ClientSQLiteDatabase | ClientSQLiteTransactionScope,
  row: typeof containerSyncWatermarks.$inferInsert,
) {
  const value = <T>(column: { name: string }, bound: T) =>
    sql<T>`${bound}`.as(column.name);
  const columns = containerSyncWatermarks;
  const selection = {
    laneKind: value(columns.laneKind, row.laneKind),
    laneId: containers.id,
    watermarkUpdatedAt: value(
      columns.watermarkUpdatedAt,
      row.watermarkUpdatedAt ?? null,
    ),
    watermarkId: value(columns.watermarkId, row.watermarkId ?? null),
    cursorFormat: value(
      columns.cursorFormat,
      row.cursorFormat ?? columns.cursorFormat.default,
    ),
    updatedAt: value(columns.updatedAt, row.updatedAt ?? null),
    checkedAt: value(columns.checkedAt, row.checkedAt ?? null),
  };
  const selectedKeys = Object.keys(selection);
  if (
    selectedKeys.length !== CONTAINER_SYNC_WATERMARK_COLUMNS.length ||
    selectedKeys.some(
      (key, index) => key !== CONTAINER_SYNC_WATERMARK_COLUMNS[index],
    )
  ) {
    throw new Error(
      `storedContainerLaneRow columns (${selectedKeys.join(", ")}) do not match container_sync_watermarks (${CONTAINER_SYNC_WATERMARK_COLUMNS.join(", ")})`,
    );
  }
  return db
    .select(selection)
    .from(containers)
    .where(eq(containers.id, row.laneId));
}

async function upsertDirectLaneGroup(
  db: ClientSQLiteDatabase | ClientSQLiteTransactionScope,
  rows: ReadonlyArray<typeof containerSyncWatermarks.$inferInsert>,
  set: Record<string, unknown>,
): Promise<void> {
  for (
    let offset = 0;
    offset < rows.length;
    offset += WATERMARK_INSERT_BATCH_SIZE
  ) {
    const chunk = rows.slice(offset, offset + WATERMARK_INSERT_BATCH_SIZE);
    await db
      .insert(containerSyncWatermarks)
      .values(chunk)
      .onConflictDoUpdate({
        target: [
          containerSyncWatermarks.laneKind,
          containerSyncWatermarks.laneId,
        ],
        set,
      })
      .run();
  }
}

interface PartitionedLaneFetches<TLane> {
  readonly bothRows: Array<typeof containerSyncWatermarks.$inferInsert>;
  readonly checkedOnlyRows: Array<typeof containerSyncWatermarks.$inferInsert>;
  readonly documentEntries: Array<ContainerSyncLaneFetchShape<TLane>>;
  readonly watermarkOnlyRows: Array<
    typeof containerSyncWatermarks.$inferInsert
  >;
}

function partitionLaneFetches<TLane>(
  entries: Iterable<ContainerSyncLaneFetchShape<TLane>>,
  nowIso: string,
  isDocumentLane: (lane: TLane) => boolean,
  toLaneKey: (lane: TLane) => { laneId: string; laneKind: string },
): PartitionedLaneFetches<TLane> {
  const checkedOnlyRows: Array<typeof containerSyncWatermarks.$inferInsert> =
    [];
  const watermarkOnlyRows: Array<typeof containerSyncWatermarks.$inferInsert> =
    [];
  const bothRows: Array<typeof containerSyncWatermarks.$inferInsert> = [];
  const documentEntries: Array<ContainerSyncLaneFetchShape<TLane>> = [];

  for (const entry of entries) {
    if (isDocumentLane(entry.lane)) {
      documentEntries.push(entry);
      continue;
    }
    const key = toLaneKey(entry.lane);
    const { checked, watermark } = entry.fetch;
    if (watermark && checked) {
      bothRows.push({
        ...key,
        checkedAt: nowIso,
        cursorFormat: 2,
        updatedAt: nowIso,
        watermarkId: watermark.id,
        watermarkUpdatedAt: watermark.updatedAt,
      });
    } else if (watermark) {
      watermarkOnlyRows.push({
        ...key,
        cursorFormat: 2,
        updatedAt: nowIso,
        watermarkId: watermark.id,
        watermarkUpdatedAt: watermark.updatedAt,
      });
    } else if (checked) {
      checkedOnlyRows.push({ ...key, checkedAt: nowIso });
    }
  }
  return { bothRows, checkedOnlyRows, documentEntries, watermarkOnlyRows };
}

export async function recordWatermarkLaneFetches<TLane>(input: {
  readonly entries: ReadonlyArray<ContainerSyncLaneFetchShape<TLane>>;
  readonly execSql: ExecSql;
  readonly isDocumentLane: (lane: TLane) => boolean;
  readonly nowIso: string;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly toLaneKey: (lane: TLane) => { laneId: string; laneKind: string };
}): Promise<boolean> {
  const active = input.entries.filter(
    ({ fetch }) => fetch.checked || fetch.watermark !== null,
  );
  if (active.length === 0) return true;
  await ensureSqlTables(input.execSql, [
    ...containerSyncWatermarkTables,
    ...containerTableSchemas,
  ]);
  const deduped = new Map<string, ContainerSyncLaneFetchShape<TLane>>();
  for (const entry of active) {
    const key = input.toLaneKey(entry.lane);
    const mapKey = `${key.laneKind}\0${key.laneId}`;
    const prev = deduped.get(mapKey);
    deduped.set(
      mapKey,
      prev
        ? {
            fetch: {
              checked: prev.fetch.checked || entry.fetch.checked,
              watermark: entry.fetch.watermark ?? prev.fetch.watermark,
            },
            lane: entry.lane,
          }
        : entry,
    );
  }
  const groups = partitionLaneFetches(
    deduped.values(),
    input.nowIso,
    input.isDocumentLane,
    input.toLaneKey,
  );
  const mutate = async (
    db: ClientSQLiteDatabase | ClientSQLiteTransactionScope,
  ) => {
    if (groups.checkedOnlyRows.length > 0) {
      await upsertDirectLaneGroup(db, groups.checkedOnlyRows, {
        checkedAt: sql`excluded.checked_at`,
      });
    }
    if (groups.watermarkOnlyRows.length > 0) {
      await upsertDirectLaneGroup(db, groups.watermarkOnlyRows, {
        cursorFormat: sql`excluded.cursor_format`,
        updatedAt: sql`excluded.updated_at`,
        watermarkId: sql`excluded.watermark_id`,
        watermarkUpdatedAt: sql`excluded.watermark_updated_at`,
      });
    }
    if (groups.bothRows.length > 0) {
      await upsertDirectLaneGroup(db, groups.bothRows, {
        checkedAt: sql`excluded.checked_at`,
        cursorFormat: sql`excluded.cursor_format`,
        updatedAt: sql`excluded.updated_at`,
        watermarkId: sql`excluded.watermark_id`,
        watermarkUpdatedAt: sql`excluded.watermark_updated_at`,
      });
    }
    for (const entry of groups.documentEntries) {
      const changed = {
        ...(entry.fetch.watermark
          ? {
              cursorFormat: 2,
              updatedAt: input.nowIso,
              watermarkId: entry.fetch.watermark.id,
              watermarkUpdatedAt: entry.fetch.watermark.updatedAt,
            }
          : {}),
        ...(entry.fetch.checked ? { checkedAt: input.nowIso } : {}),
      };
      const row = { ...input.toLaneKey(entry.lane), ...changed };
      await db
        .insert(containerSyncWatermarks)
        .select(storedContainerLaneRow(db, row))
        .onConflictDoUpdate({
          target: [
            containerSyncWatermarks.laneKind,
            containerSyncWatermarks.laneId,
          ],
          set: changed,
        })
        .run();
    }
  };
  const runtime = getClientSQLitePersistenceRuntime(input.execSql);
  if (!input.stillCurrent) {
    await runtime.runMutation(mutate);
    return true;
  }
  return (await runtime.guardedTransaction(mutate, input.stillCurrent))
    .committed;
}
