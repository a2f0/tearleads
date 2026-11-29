import type { SyncWatermark } from "@tearleads/validators/response";
import {
  and,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  containers,
  containerTableSchemas,
} from "../../sqlite/schema/containerSchema";
import {
  containerSyncWatermarks,
  containerSyncWatermarkTables,
  documentLaneRevalidations,
} from "../../sqlite/schema/containerSyncWatermarkSchema";
import {
  type ClientSQLiteDatabase,
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";

const CONTAINER_PARENT_LANE = "container_parent";
const CONTAINER_RESTORATION_LANE = "container_restoration";
export const CONTAINER_DOCUMENTS_LANE = "container_documents";
const ROOT_CONTAINER_PARENT_LANE_ID = "root";
const CONTAINER_PARENT_LANE_ID_PREFIX = "parent:";
// Each lane predicate binds two values, so keep batches comfortably under
// SQLite's variable limit when a caller reads many lanes at once.
const LANE_SELECT_BATCH_SIZE = 100;

export type ContainerSyncWatermarkLane =
  | {
      kind: typeof CONTAINER_PARENT_LANE;
      parentId: string | null;
    }
  | {
      kind: typeof CONTAINER_DOCUMENTS_LANE | typeof CONTAINER_RESTORATION_LANE;
      containerId: string;
    };

interface SelectedContainerSyncWatermark {
  laneId: string;
  laneKind: string;
  updatedAt: string | null;
  cursorFormat: number;
  watermarkId: string | null;
  watermarkUpdatedAt: string | null;
}

interface ContainerSyncWatermarkRecord {
  laneId: string;
  laneKind: string;
  updatedAt: string;
  watermark: SyncWatermark;
}

export interface ContainerSyncLaneCheckRecord {
  checkedAt: string;
  laneId: string;
  laneKind: string;
}

interface ContainerSyncMarkerMutationOptions {
  readonly stillCurrent?: (() => boolean) | undefined;
}

export const containerParentSyncLane = (
  parentId: string | null,
): ContainerSyncWatermarkLane => ({
  kind: CONTAINER_PARENT_LANE,
  parentId,
});

export const containerContentsSyncLane = (
  containerId: string,
): ContainerSyncWatermarkLane => ({
  kind: CONTAINER_DOCUMENTS_LANE,
  containerId,
});

export function containerSyncWatermarkLaneKey(
  lane: ContainerSyncWatermarkLane,
): {
  laneId: string;
  laneKind: string;
} {
  switch (lane.kind) {
    case CONTAINER_PARENT_LANE:
      return {
        laneKind: lane.kind,
        laneId: containerParentLaneId(lane.parentId),
      };
    case CONTAINER_RESTORATION_LANE:
    case CONTAINER_DOCUMENTS_LANE:
      return {
        laneKind: lane.kind,
        laneId: lane.containerId,
      };
  }
}

function containerParentLaneId(parentId: string | null): string {
  return parentId === null
    ? ROOT_CONTAINER_PARENT_LANE_ID
    : `${CONTAINER_PARENT_LANE_ID_PREFIX}${parentId}`;
}

/**
 * The lane-state half of the container-delete cascade (cursor and freshness
 * marker share one row), statement-only so the caller can run it inside one
 * atomic transaction alongside the rest of the cascade.
 */
export async function deleteContainerWatermarksInTransaction(
  tx: ClientSQLiteDatabase | ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
): Promise<void> {
  const uniqueContainerIds = Array.from(new Set(containerIds));
  if (uniqueContainerIds.length === 0) return;
  await tx
    .delete(containerSyncWatermarks)
    .where(
      or(
        and(
          eq(containerSyncWatermarks.laneKind, CONTAINER_PARENT_LANE),
          inArray(
            containerSyncWatermarks.laneId,
            uniqueContainerIds.map(containerParentLaneId),
          ),
        ),
        and(
          inArray(containerSyncWatermarks.laneKind, [
            CONTAINER_DOCUMENTS_LANE,
            CONTAINER_RESTORATION_LANE,
          ]),
          inArray(containerSyncWatermarks.laneId, uniqueContainerIds),
        ),
      ),
    )
    .run();
  // A listing owed to a deleted container's lane has nothing left to list.
  await tx
    .delete(documentLaneRevalidations)
    .where(inArray(documentLaneRevalidations.containerId, uniqueContainerIds))
    .run();
}

function mapSelectedWatermarkRecord(
  row: SelectedContainerSyncWatermark,
): ContainerSyncWatermarkRecord | null {
  // A lane checked before any cursor was saved has no watermark yet.
  if (
    row.watermarkId === null ||
    row.watermarkUpdatedAt === null ||
    row.updatedAt === null ||
    (row.cursorFormat === 1 && row.watermarkId.includes("/"))
  ) {
    return null;
  }
  return {
    laneId: row.laneId,
    laneKind: row.laneKind,
    updatedAt: row.updatedAt,
    watermark: { id: row.watermarkId, updatedAt: row.watermarkUpdatedAt },
  };
}

const CONTAINER_SYNC_WATERMARK_COLUMNS = Object.keys(
  getTableColumns(containerSyncWatermarks),
);

/**
 * `row`, selected from the stored container its lane id names, so that a
 * container this device does not store gets no row: a listing in flight
 * across the container's delete would otherwise write one after the cascade
 * removed it.
 *
 * Drizzle's `insert(...).select(...)` lists every table column in schema
 * order, so the select keys below are checked against the table's columns to
 * prevent silent swaps or missing optional columns on schema edits.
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

function laneKeyString(input: { laneId: string; laneKind: string }): string {
  return `${input.laneKind}\0${input.laneId}`;
}

function uniqueLaneKeys(
  lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
): Array<{ laneId: string; laneKind: string }> {
  const byKey = new Map<string, { laneId: string; laneKind: string }>();
  for (const lane of lanes) {
    const laneKey = containerSyncWatermarkLaneKey(lane);
    byKey.set(laneKeyString(laneKey), laneKey);
  }
  return [...byKey.values()];
}

function laneKeyPredicate(laneKey: { laneId: string; laneKind: string }): SQL {
  return and(
    eq(containerSyncWatermarks.laneKind, laneKey.laneKind),
    eq(containerSyncWatermarks.laneId, laneKey.laneId),
  ) as SQL;
}

async function runGuardedWatermarkMutation(
  execSql: ExecSql,
  mutate: (
    db: ClientSQLiteDatabase | ClientSQLiteTransactionScope,
  ) => Promise<void>,
  options?: ContainerSyncMarkerMutationOptions,
): Promise<boolean> {
  const runtime = getClientSQLitePersistenceRuntime(execSql);
  if (!options?.stillCurrent) {
    await runtime.runMutation(mutate);
    return true;
  }
  return (await runtime.guardedTransaction(mutate, options.stillCurrent))
    .committed;
}

async function forEachLaneBatch(
  lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
  onBatch: (whereClause: SQL) => Promise<void>,
): Promise<void> {
  const laneKeys = uniqueLaneKeys(lanes);
  for (let i = 0; i < laneKeys.length; i += LANE_SELECT_BATCH_SIZE) {
    const predicates = laneKeys
      .slice(i, i + LANE_SELECT_BATCH_SIZE)
      .map(laneKeyPredicate);
    const whereClause =
      predicates.length === 1 ? predicates[0] : or(...predicates);
    if (whereClause) await onBatch(whereClause);
  }
}

async function selectLaneRowsInBatches<TRow>(
  lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
  selectBatch: (whereClause: SQL) => Promise<TRow[]>,
): Promise<TRow[]> {
  const rows: TRow[] = [];
  await forEachLaneBatch(lanes, async (whereClause) => {
    rows.push(...(await selectBatch(whereClause)));
  });
  return rows;
}

async function selectWatermarkRows(
  execSql: ExecSql,
  lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
): Promise<SelectedContainerSyncWatermark[]> {
  await ensureSqlTables(execSql, containerSyncWatermarkTables);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  return selectLaneRowsInBatches(lanes, (whereClause) =>
    db
      .select({
        laneId: containerSyncWatermarks.laneId,
        laneKind: containerSyncWatermarks.laneKind,
        updatedAt: containerSyncWatermarks.updatedAt,
        cursorFormat: containerSyncWatermarks.cursorFormat,
        watermarkId: containerSyncWatermarks.watermarkId,
        watermarkUpdatedAt: containerSyncWatermarks.watermarkUpdatedAt,
      })
      .from(containerSyncWatermarks)
      .where(whereClause),
  );
}

async function selectCheckRows(
  execSql: ExecSql,
  lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
): Promise<ContainerSyncLaneCheckRecord[]> {
  await ensureSqlTables(execSql, containerSyncWatermarkTables);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  return selectLaneRowsInBatches(lanes, async (whereClause) =>
    (
      await db
        .select({
          checkedAt: containerSyncWatermarks.checkedAt,
          laneId: containerSyncWatermarks.laneId,
          laneKind: containerSyncWatermarks.laneKind,
        })
        .from(containerSyncWatermarks)
        .where(and(whereClause, isNotNull(containerSyncWatermarks.checkedAt)))
    ).flatMap(({ checkedAt, laneId, laneKind }) =>
      checkedAt === null ? [] : [{ checkedAt, laneId, laneKind }],
    ),
  );
}

/**
 * Per-lane container sync cursors and freshness markers, bound to one
 * executor and clock. Each method ensures its table and runs its own
 * mutation; a caller already inside a transaction composes
 * `deleteContainerWatermarksInTransaction` with the locked handle instead.
 */
export class ContainerSyncWatermarkRepository {
  private readonly execSql: ExecSql;
  private readonly now: () => Date;

  constructor(execSql: ExecSql, now: () => Date = () => new Date()) {
    this.execSql = execSql;
    this.now = now;
  }

  async loadWatermark(
    lane: ContainerSyncWatermarkLane,
  ): Promise<SyncWatermark | null> {
    const [record] = await this.loadWatermarkRecords([lane]);
    return record?.watermark ?? null;
  }

  async loadWatermarkRecords(
    lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
  ): Promise<Array<ContainerSyncWatermarkRecord | null>> {
    const recordsByKey = new Map<string, ContainerSyncWatermarkRecord>();
    for (const row of await selectWatermarkRows(this.execSql, lanes)) {
      const record = mapSelectedWatermarkRecord(row);
      if (record) recordsByKey.set(laneKeyString(record), record);
    }
    return lanes.map(
      (lane) =>
        recordsByKey.get(laneKeyString(containerSyncWatermarkLaneKey(lane))) ??
        null,
    );
  }

  async loadCheckRecords(
    lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
  ): Promise<Array<ContainerSyncLaneCheckRecord | null>> {
    const recordsByKey = new Map<string, ContainerSyncLaneCheckRecord>();
    for (const row of await selectCheckRows(this.execSql, lanes)) {
      recordsByKey.set(laneKeyString(row), row);
    }
    return lanes.map(
      (lane) =>
        recordsByKey.get(laneKeyString(containerSyncWatermarkLaneKey(lane))) ??
        null,
    );
  }

  /** Container ids whose document lane an applied listing settled. */
  async listSettledContainerDocumentLaneIds(): Promise<ReadonlySet<string>> {
    await ensureSqlTables(this.execSql, containerSyncWatermarkTables);
    const { db } = getClientSQLitePersistenceRuntime(this.execSql);
    const rows = await db
      .select({ laneId: containerSyncWatermarks.laneId })
      .from(containerSyncWatermarks)
      .where(
        and(
          eq(containerSyncWatermarks.laneKind, CONTAINER_DOCUMENTS_LANE),
          isNotNull(containerSyncWatermarks.checkedAt),
        ),
      );
    return new Set(rows.map((row) => row.laneId));
  }

  markChecked(
    lane: ContainerSyncWatermarkLane,
    options?: ContainerSyncMarkerMutationOptions,
  ): Promise<boolean> {
    return this.recordLaneFetch(
      lane,
      { checked: true, watermark: null },
      options,
    );
  }

  saveWatermark(
    lane: ContainerSyncWatermarkLane,
    watermark: SyncWatermark,
    options?: ContainerSyncMarkerMutationOptions,
  ): Promise<boolean> {
    return this.recordLaneFetch(lane, { checked: false, watermark }, options);
  }

  /** Rewinds saved cursors behind a gap while keeping freshness markers intact. */
  async clearWatermarks(
    lanes: ReadonlyArray<ContainerSyncWatermarkLane>,
    options?: ContainerSyncMarkerMutationOptions,
  ): Promise<boolean> {
    if (lanes.length === 0) return true;
    await ensureSqlTables(this.execSql, containerSyncWatermarkTables);
    return runGuardedWatermarkMutation(
      this.execSql,
      async (db) => {
        await forEachLaneBatch(lanes, async (whereClause) => {
          await db
            .update(containerSyncWatermarks)
            .set({
              updatedAt: null,
              watermarkId: null,
              watermarkUpdatedAt: null,
            })
            .where(whereClause)
            .run();
        });
      },
      options,
    );
  }

  /**
   * Upserts one lane row in a single statement: the cursor when `watermark`
   * is set and the freshness marker when `checked`; the other half is kept.
   * A document lane's row is written only while its container is stored.
   * Resolves false only when `stillCurrent` refused the write: a document
   * lane of a container not stored has no row to record, which is not a
   * refusal.
   */
  async recordLaneFetch(
    lane: ContainerSyncWatermarkLane,
    fetch: {
      readonly checked: boolean;
      readonly watermark: SyncWatermark | null;
    },
    options?: ContainerSyncMarkerMutationOptions,
  ): Promise<boolean> {
    if (!fetch.checked && !fetch.watermark) return true;
    await ensureSqlTables(this.execSql, [
      ...containerSyncWatermarkTables,
      ...containerTableSchemas,
    ]);
    const now = this.now().toISOString();
    const changed = {
      ...(fetch.watermark
        ? {
            updatedAt: now,
            cursorFormat: 2,
            watermarkId: fetch.watermark.id,
            watermarkUpdatedAt: fetch.watermark.updatedAt,
          }
        : {}),
      ...(fetch.checked ? { checkedAt: now } : {}),
    };
    const row = { ...containerSyncWatermarkLaneKey(lane), ...changed };
    return runGuardedWatermarkMutation(
      this.execSql,
      async (db) => {
        const insert = db.insert(containerSyncWatermarks);
        await (lane.kind === CONTAINER_DOCUMENTS_LANE
          ? insert.select(storedContainerLaneRow(db, row))
          : insert.values(row)
        )
          .onConflictDoUpdate({
            target: [
              containerSyncWatermarks.laneKind,
              containerSyncWatermarks.laneId,
            ],
            set: changed,
          })
          .run();
      },
      options,
    );
  }
}
