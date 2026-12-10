import {
  DOCUMENT_SEARCH_MAX_TITLE_CHARS,
  normalizeDocumentSearchText,
} from "../../documents";
import { waitForRead } from "../../shared/waitForRead";
import { readRowString } from "../../sqlite/rows/sqlRowReaders";
import {
  CONTAINER_SEARCH_CONTENT_TABLE,
  CONTAINER_SEARCH_FTS_TABLES,
  CONTAINER_SEARCH_FTS_TRIGRAM_DDL,
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  CONTAINER_SEARCH_FTS_WORD_DDL,
  CONTAINER_SEARCH_FTS_WORD_TABLE,
  containerSearchTables,
} from "../../sqlite/schema/containerSearchSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  resolveCanonicalExecSql,
  runOncePerConnection,
  runSerializedSqlMutation,
  type SqlRow,
} from "../../sqlite/sqlSchema";
import {
  ensureContainerTables,
  getContainerDisplayNameSql,
} from "./containerPersistence";

const CONTAINER_SEARCH_TYPE_TEXT = "folder folders";

interface StoredContainerSearchRow {
  readonly name: string;
  readonly rowid: number;
  readonly typeText: string;
}

interface ContainerSearchDiffRow {
  readonly containerId: string;
  readonly op: "delete" | "upsert";
  readonly sourceName: string;
}

type ContainerSearchFtsTableName = (typeof CONTAINER_SEARCH_FTS_TABLES)[number];

const CONTAINER_SEARCH_FTS_SPECS: ReadonlyArray<{
  readonly ddl: string;
  readonly table: ContainerSearchFtsTableName;
}> = [
  {
    ddl: CONTAINER_SEARCH_FTS_WORD_DDL,
    table: CONTAINER_SEARCH_FTS_WORD_TABLE,
  },
  {
    ddl: CONTAINER_SEARCH_FTS_TRIGRAM_DDL,
    table: CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  },
];

const RESOLVED_CONTAINER_NAME_SQL = getContainerDisplayNameSql("c");

const CONTAINER_SEARCH_DIFF_SQL = `
  SELECT
    'delete' AS op,
    cs.container_id AS container_id,
    '' AS source_name
  FROM "${CONTAINER_SEARCH_CONTENT_TABLE}" cs
  WHERE NOT EXISTS (SELECT 1 FROM containers c WHERE c.id = cs.container_id)
  UNION ALL
  SELECT
    'upsert' AS op,
    c.id AS container_id,
    ${RESOLVED_CONTAINER_NAME_SQL} AS source_name
  FROM containers c
  LEFT JOIN "${CONTAINER_SEARCH_CONTENT_TABLE}" cs
    ON cs.container_id = c.id
  WHERE cs.container_id IS NULL
     OR cs.source_name != ${RESOLVED_CONTAINER_NAME_SQL}
     OR cs.type_text != ?
`;

function readNumber(row: SqlRow, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function listExistingContainerFtsTables(
  execSql: ExecSql,
): Promise<ContainerSearchFtsTableName[]> {
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?)`,
    [CONTAINER_SEARCH_FTS_WORD_TABLE, CONTAINER_SEARCH_FTS_TRIGRAM_TABLE],
  );
  const found = new Set(rows.map((row) => readRowString(row, "name")));
  return CONTAINER_SEARCH_FTS_TABLES.filter((table) => found.has(table));
}

async function loadExistingContainerSearchRow(
  execSql: ExecSql,
  containerId: string,
): Promise<StoredContainerSearchRow | null> {
  const rows = await execSql(
    `SELECT search_rowid, name, type_text
      FROM "${CONTAINER_SEARCH_CONTENT_TABLE}"
      WHERE container_id = ?
      LIMIT 1`,
    [containerId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  const rowid = readNumber(row, "search_rowid");
  if (rowid === null) {
    return null;
  }
  return {
    name: readRowString(row, "name"),
    rowid,
    typeText: readRowString(row, "type_text"),
  };
}

async function deleteContainerFtsEntries(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  row: StoredContainerSearchRow,
): Promise<void> {
  for (const table of ftsTables) {
    if (table === CONTAINER_SEARCH_FTS_WORD_TABLE) {
      await execSql(
        `INSERT INTO "${table}"("${table}", rowid, name, type_text)
         VALUES('delete', ?, ?, ?)`,
        [row.rowid, row.name, row.typeText],
      );
      continue;
    }
    await execSql(
      `INSERT INTO "${table}"("${table}", rowid, name)
       VALUES('delete', ?, ?)`,
      [row.rowid, row.name],
    );
  }
}

async function insertContainerFtsEntries(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  rowid: number,
  name: string,
  typeText: string,
): Promise<void> {
  for (const table of ftsTables) {
    if (table === CONTAINER_SEARCH_FTS_WORD_TABLE) {
      await execSql(
        `INSERT INTO "${table}"(rowid, name, type_text)
         VALUES(?, ?, ?)`,
        [rowid, name, typeText],
      );
      continue;
    }
    await execSql(
      `INSERT INTO "${table}"(rowid, name)
       VALUES(?, ?)`,
      [rowid, name],
    );
  }
}

async function ensureMissingContainerFtsTablesInTransaction(
  lockedExecSql: ExecSql,
): Promise<void> {
  const existing = new Set(await listExistingContainerFtsTables(lockedExecSql));
  const missing = CONTAINER_SEARCH_FTS_SPECS.filter(
    (spec) => !existing.has(spec.table),
  );
  if (missing.length === 0) {
    return;
  }

  for (const spec of missing) {
    await lockedExecSql(spec.ddl);
  }

  const countRows = await lockedExecSql(
    `SELECT 1 AS has_rows FROM "${CONTAINER_SEARCH_CONTENT_TABLE}" LIMIT 1`,
  );
  if (countRows.length === 0) {
    return;
  }

  for (const spec of missing) {
    await lockedExecSql(
      `INSERT INTO "${spec.table}"("${spec.table}") VALUES('rebuild')`,
    );
  }
}

async function readContainerSearchDiff(
  execSql: ExecSql,
): Promise<ContainerSearchDiffRow[]> {
  const rows = await execSql(CONTAINER_SEARCH_DIFF_SQL, [
    CONTAINER_SEARCH_TYPE_TEXT,
  ]);
  const diff: ContainerSearchDiffRow[] = [];
  for (const row of rows) {
    const containerId = readRowString(row, "container_id");
    if (containerId.length === 0) {
      continue;
    }
    const op = readRowString(row, "op") === "delete" ? "delete" : "upsert";
    diff.push({
      containerId,
      op,
      sourceName: readRowString(row, "source_name"),
    });
  }
  return diff;
}

async function applyContainerSearchDeleteInTransaction(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  containerId: string,
): Promise<void> {
  const existing = await loadExistingContainerSearchRow(execSql, containerId);
  if (!existing) {
    return;
  }
  if (ftsTables.length > 0) {
    await deleteContainerFtsEntries(execSql, ftsTables, existing);
  }
  await execSql(
    `DELETE FROM "${CONTAINER_SEARCH_CONTENT_TABLE}" WHERE container_id = ?`,
    [containerId],
  );
}

function selectContainerFtsTablesToUpdate(
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  nameChanged: boolean,
  typeChanged: boolean,
): ReadonlyArray<ContainerSearchFtsTableName> {
  if (nameChanged) {
    return ftsTables;
  }
  if (typeChanged) {
    return ftsTables.filter(
      (table) => table === CONTAINER_SEARCH_FTS_WORD_TABLE,
    );
  }
  return [];
}

async function applyContainerSearchUpsertInTransaction(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  containerId: string,
  sourceName: string,
): Promise<void> {
  const normalizedName = normalizeDocumentSearchText(
    sourceName,
    DOCUMENT_SEARCH_MAX_TITLE_CHARS,
  );
  const existing = await loadExistingContainerSearchRow(execSql, containerId);
  if (existing) {
    const ftsTablesToUpdate = selectContainerFtsTablesToUpdate(
      ftsTables,
      existing.name !== normalizedName,
      existing.typeText !== CONTAINER_SEARCH_TYPE_TEXT,
    );
    if (ftsTablesToUpdate.length > 0) {
      await deleteContainerFtsEntries(execSql, ftsTablesToUpdate, existing);
    }
    await execSql(
      `UPDATE "${CONTAINER_SEARCH_CONTENT_TABLE}"
          SET source_name = ?,
              name = ?,
              type_text = ?
        WHERE container_id = ?`,
      [sourceName, normalizedName, CONTAINER_SEARCH_TYPE_TEXT, containerId],
    );
    if (ftsTablesToUpdate.length > 0) {
      await insertContainerFtsEntries(
        execSql,
        ftsTablesToUpdate,
        existing.rowid,
        normalizedName,
        CONTAINER_SEARCH_TYPE_TEXT,
      );
    }
    return;
  }

  await execSql(
    `INSERT INTO "${CONTAINER_SEARCH_CONTENT_TABLE}"
       (container_id, source_name, name, type_text)
     VALUES (?, ?, ?, ?)`,
    [containerId, sourceName, normalizedName, CONTAINER_SEARCH_TYPE_TEXT],
  );
  if (ftsTables.length === 0) {
    return;
  }
  const inserted = await loadExistingContainerSearchRow(execSql, containerId);
  if (inserted) {
    await insertContainerFtsEntries(
      execSql,
      ftsTables,
      inserted.rowid,
      normalizedName,
      CONTAINER_SEARCH_TYPE_TEXT,
    );
  }
}

/**
 * Ensure the regular container search backing table and both external-content
 * FTS5 virtual tables exist. When either FTS5 virtual table is created over an
 * already-populated `container_search_content` table (such as after a local
 * backup restore), rebuild that virtual table immediately.
 */
export async function ensureContainerSearchSchema(
  execSql: ExecSql,
): Promise<void> {
  await runOncePerConnection(
    execSql,
    "ensure:container-search-fts",
    async () => {
      await ensureSqlTables(execSql, containerSearchTables);
      await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
        getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
          async () => {
            await ensureMissingContainerFtsTablesInTransaction(lockedExecSql);
          },
          { behavior: "immediate" },
        ),
      );
    },
  );
}

interface ContainerSearchSyncOptions {
  /**
   * Do not join a sync pass that began before this call: wait for it, then
   * start or join a later one so every container written before the call is
   * reflected in the FTS5 index.
   */
  readonly fresh?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface ActiveContainerSearchSyncRun {
  readonly promise: Promise<void>;
  readonly sequence: number;
}

interface ScopedContainerSearchSync {
  activeRun: ActiveContainerSearchSyncRun | null;
  startedRuns: number;
}

const containerSearchSyncByDatabase = new WeakMap<
  ExecSql,
  ScopedContainerSearchSync
>();

function getOrCreateContainerSearchSync(
  execSql: ExecSql,
): ScopedContainerSearchSync {
  const database = resolveCanonicalExecSql(execSql);
  let coordinator = containerSearchSyncByDatabase.get(database);
  if (!coordinator) {
    coordinator = { activeRun: null, startedRuns: 0 };
    containerSearchSyncByDatabase.set(database, coordinator);
  }
  return coordinator;
}

async function runContainerSearchSyncOnce(execSql: ExecSql): Promise<void> {
  await ensureContainerTables(execSql);
  await ensureContainerSearchSchema(execSql);
  const initialDiff = await readContainerSearchDiff(execSql);
  if (initialDiff.length === 0) {
    return;
  }

  await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        const liveDiff = await readContainerSearchDiff(lockedExecSql);
        if (liveDiff.length === 0) {
          return;
        }
        const ftsTables = await listExistingContainerFtsTables(lockedExecSql);
        for (const change of liveDiff) {
          if (change.op === "delete") {
            await applyContainerSearchDeleteInTransaction(
              lockedExecSql,
              ftsTables,
              change.containerId,
            );
          } else {
            await applyContainerSearchUpsertInTransaction(
              lockedExecSql,
              ftsTables,
              change.containerId,
              change.sourceName,
            );
          }
        }
      },
      { behavior: "immediate" },
    ),
  );
}

/**
 * Incrementally reconcile `container_search_content` and both container FTS5
 * virtual tables against `containers`. Single-flights per database so
 * concurrent callers share one diff scan; returns with zero writes when no
 * container has been added, renamed, or removed.
 */
export async function syncContainerSearchIndex(
  execSql: ExecSql,
  options: ContainerSearchSyncOptions = {},
): Promise<void> {
  const coordinator = getOrCreateContainerSearchSync(execSql);
  const firstJoinableRun = options.fresh ? coordinator.startedRuns + 1 : 0;

  for (;;) {
    if (options.signal?.aborted) {
      return;
    }
    const existing = coordinator.activeRun;
    if (existing && existing.sequence < firstJoinableRun) {
      await waitForRead(existing.promise, options.signal).catch(
        () => undefined,
      );
      continue;
    }
    let runHandle = existing;
    if (!runHandle) {
      coordinator.startedRuns += 1;
      const created: ActiveContainerSearchSyncRun = {
        promise: Promise.resolve().then(async () => {
          try {
            await runContainerSearchSyncOnce(execSql);
          } finally {
            if (coordinator.activeRun === created) {
              coordinator.activeRun = null;
            }
          }
        }),
        sequence: coordinator.startedRuns,
      };
      coordinator.activeRun = created;
      runHandle = created;
    }
    try {
      await waitForRead(runHandle.promise, options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        return;
      }
      throw error;
    }
    return;
  }
}
