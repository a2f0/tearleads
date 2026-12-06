import {
  DOCUMENTS_APP_KIND,
  REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE,
} from "../../../documents/documentConstants";
import { sqliteRowsPerStatement } from "../../../sqlite/sqliteBindBudget";
import type { ExecSql, SqlRow } from "../../../sqlite/sqlSchema";

const REQUIRED_DOCUMENTS_COLUMNS = [
  "app_kind",
  "document_id",
  "local_id",
  "restored_from_backup",
  "sync_failure_attempted_at",
  "sync_failure_code",
  "sync_failure_message",
  "updated_at",
] as const;

const DOCUMENT_STORE_SIDE_TABLES = [
  "container_document_tombstone_holds",
  "document_calendar_index",
  "document_calendar_items",
  "document_projection",
  "document_search_content",
] as const;

const IN_CLAUSE_BATCH_SIZE = Math.max(1, sqliteRowsPerStatement(1) - 8);

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function chunks<T>(values: ReadonlyArray<T>, size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

async function readTableColumns(
  execSql: ExecSql,
  tableName: string,
): Promise<Set<string>> {
  const rows = await execSql("SELECT name FROM pragma_table_info(?)", [
    tableName,
  ]);
  return new Set(rows.map((row) => readString(row, "name")).filter(Boolean));
}

async function listExistingTables(
  execSql: ExecSql,
  tableNames: ReadonlyArray<string>,
): Promise<Set<string>> {
  const placeholders = tableNames.map(() => "?").join(", ");
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (${placeholders})`,
    [...tableNames],
  );
  return new Set(rows.map((row) => readString(row, "name")).filter(Boolean));
}

async function deleteRowsByColumn(input: {
  readonly columnName: string;
  readonly execSql: ExecSql;
  readonly tableName: string;
  readonly values: ReadonlyArray<string>;
}): Promise<void> {
  for (const batch of chunks(input.values, IN_CLAUSE_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    await input.execSql(
      `DELETE FROM "${input.tableName}"
        WHERE "${input.columnName}" IN (${placeholders})`,
      batch,
    );
  }
}

async function detachPurgedProjections(input: {
  readonly execSql: ExecSql;
  readonly matched: ReadonlyArray<{
    readonly localId: string;
    readonly organizationId: string;
  }>;
  readonly now: string;
}): Promise<void> {
  const columns = await readTableColumns(input.execSql, "document_projection");
  if (!columns.has("local_id") || !columns.has("container_id")) {
    return;
  }
  const hasOrgId = columns.has("organization_id");
  const hasUpdatedAt = columns.has("updated_at");
  for (const row of input.matched) {
    const setClauses = ["container_id = NULL"];
    const params: string[] = [];
    if (hasOrgId && row.organizationId.length > 0) {
      setClauses.push(
        "organization_id = COALESCE(NULLIF(organization_id, ''), ?)",
      );
      params.push(row.organizationId);
    }
    if (hasUpdatedAt) {
      setClauses.push("updated_at = ?");
      params.push(input.now);
    }
    params.push(row.localId);
    await input.execSql(
      `UPDATE "document_projection"
          SET ${setClauses.join(", ")}
        WHERE local_id = ?`,
      params,
    );
  }
}

async function clearPurgedDocumentStoreSideTables(input: {
  readonly documentIds: ReadonlyArray<string>;
  readonly execSql: ExecSql;
  readonly localIds: ReadonlyArray<string>;
  readonly matched: ReadonlyArray<{
    readonly localId: string;
    readonly organizationId: string;
  }>;
  readonly now: string;
}): Promise<void> {
  const tables = await listExistingTables(
    input.execSql,
    DOCUMENT_STORE_SIDE_TABLES,
  );
  if (tables.has("document_projection")) {
    await detachPurgedProjections({
      execSql: input.execSql,
      matched: input.matched,
      now: input.now,
    });
  }
  if (tables.has("container_document_tombstone_holds")) {
    await deleteRowsByColumn({
      columnName: "document_id",
      execSql: input.execSql,
      tableName: "container_document_tombstone_holds",
      values: input.documentIds,
    });
  }
  for (const tableName of [
    "document_search_content",
    "document_calendar_items",
    "document_calendar_index",
  ] as const) {
    if (tables.has(tableName)) {
      await deleteRowsByColumn({
        columnName: "local_id",
        execSql: input.execSql,
        tableName,
        values: input.localIds,
      });
    }
  }
}

async function detachPurgedBackupDocuments(input: {
  readonly execSql: ExecSql;
  readonly now: string;
  readonly purgedOrganizationByDocumentId: ReadonlyMap<string, string>;
}): Promise<string[]> {
  if (input.purgedOrganizationByDocumentId.size === 0) {
    return [];
  }
  const remoteRows = await input.execSql(
    `SELECT local_id, document_id
       FROM "documents"
      WHERE app_kind = ?
        AND document_id IS NOT NULL`,
    [DOCUMENTS_APP_KIND],
  );
  const matched: Array<{
    readonly documentId: string;
    readonly localId: string;
    readonly organizationId: string;
  }> = [];
  for (const row of remoteRows) {
    const localId = readString(row, "local_id");
    const documentId = readString(row, "document_id");
    const organizationId = input.purgedOrganizationByDocumentId.get(documentId);
    if (localId && documentId && organizationId !== undefined) {
      matched.push({ documentId, localId, organizationId });
    }
  }
  if (matched.length === 0) {
    return [];
  }

  const localIds = matched.map((row) => row.localId);
  const documentIds = Array.from(new Set(matched.map((row) => row.documentId)));
  for (const batch of chunks(localIds, IN_CLAUSE_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    await input.execSql(
      `UPDATE "documents"
          SET sync_failure_code = 'remotely_purged',
              sync_failure_message = ?,
              sync_failure_attempted_at = ?,
              restored_from_backup = 0,
              updated_at = ?
        WHERE app_kind = ?
          AND local_id IN (${placeholders})`,
      [
        REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE,
        input.now,
        input.now,
        DOCUMENTS_APP_KIND,
        ...batch,
      ],
    );
  }

  await clearPurgedDocumentStoreSideTables({
    documentIds,
    execSql: input.execSql,
    localIds,
    matched,
    now: input.now,
  });
  return documentIds;
}

/**
 * Reconciles Document Store & Sync tables inside a local backup restore
 * transaction: already-purged documents detach read-only into Recovery and
 * remaining remote-backed documents are stamped with `restored_from_backup = 1`.
 */
export async function reconcileRestoredBackupDocumentsInStore(input: {
  readonly execSql: ExecSql;
  readonly now: string;
  readonly purgedOrganizationByDocumentId: ReadonlyMap<string, string>;
}): Promise<string[]> {
  const columns = await readTableColumns(input.execSql, "documents");
  if (!REQUIRED_DOCUMENTS_COLUMNS.every((column) => columns.has(column))) {
    return [];
  }

  const purgedDocumentIds = await detachPurgedBackupDocuments(input);

  await input.execSql(
    `UPDATE "documents"
        SET restored_from_backup = 1
      WHERE app_kind = ?
        AND document_id IS NOT NULL
        AND (sync_failure_code IS NULL OR sync_failure_code <> 'remotely_purged')`,
    [DOCUMENTS_APP_KIND],
  );
  return purgedDocumentIds;
}
