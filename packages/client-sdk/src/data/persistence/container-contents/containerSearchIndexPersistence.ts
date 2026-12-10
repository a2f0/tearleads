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
  /** The stored row the change replaces or removes; null for a new container. */
  readonly existing: StoredContainerSearchRow | null;
  readonly op: "delete" | "upsert";
  readonly sourceName: string;
}

/** The changes to apply, with the FTS5 tables that exist to receive them. */
interface ContainerSearchLiveDiff {
  readonly changes: ReadonlyArray<ContainerSearchDiffRow>;
  readonly ftsTables: ReadonlyArray<ContainerSearchFtsTableName>;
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

// The table names are constants of this build, so they are inlined: the
// subquery then folds into the diff without shifting its binds.
const EXISTING_CONTAINER_FTS_TABLES_SQL = `(
  SELECT group_concat(name) FROM sqlite_master
   WHERE type = 'table'
     AND name IN ('${CONTAINER_SEARCH_FTS_WORD_TABLE}', '${CONTAINER_SEARCH_FTS_TRIGRAM_TABLE}')
)`;

/** The containers out of step with their search rows, plus `extraColumns`. */
function containerSearchDiffSql(extraColumns = ""): string {
  return `
  SELECT
    'delete' AS op,
    cs.container_id AS container_id,
    '' AS source_name${extraColumns}
  FROM "${CONTAINER_SEARCH_CONTENT_TABLE}" cs
  WHERE NOT EXISTS (SELECT 1 FROM containers c WHERE c.id = cs.container_id)
  UNION ALL
  SELECT
    'upsert' AS op,
    c.id AS container_id,
    ${RESOLVED_CONTAINER_NAME_SQL} AS source_name${extraColumns}
  FROM containers c
  LEFT JOIN "${CONTAINER_SEARCH_CONTENT_TABLE}" cs
    ON cs.container_id = c.id
  WHERE cs.container_id IS NULL
     OR cs.source_name != ${RESOLVED_CONTAINER_NAME_SQL}
     OR cs.type_text != ?
`;
}

// Read outside the mutation lock on every pass, only to learn whether any
// container changed, so it selects nothing more.
const CONTAINER_SEARCH_DIFF_SQL = containerSearchDiffSql();

// The same diff for the transaction that applies it: each change carries the
// stored row it replaces and the FTS5 tables that exist, so applying one
// change reads nothing more.
const CONTAINER_SEARCH_LIVE_DIFF_SQL = containerSearchDiffSql(`,
    cs.search_rowid AS search_rowid,
    cs.name AS name,
    cs.type_text AS type_text,
    ${EXISTING_CONTAINER_FTS_TABLES_SQL} AS fts_tables`);

function readNumber(row: SqlRow, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readContainerFtsTables(
  row: SqlRow | undefined,
): ContainerSearchFtsTableName[] {
  const found = new Set(readRowString(row, "fts_tables").split(","));
  return CONTAINER_SEARCH_FTS_TABLES.filter((table) => found.has(table));
}

async function listExistingContainerFtsTables(
  execSql: ExecSql,
): Promise<ContainerSearchFtsTableName[]> {
  const rows = await execSql(
    `SELECT ${EXISTING_CONTAINER_FTS_TABLES_SQL} AS fts_tables`,
  );
  return readContainerFtsTables(rows[0]);
}

function readStoredContainerSearchRow(
  row: SqlRow,
): StoredContainerSearchRow | null {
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

async function hasContainerSearchDiff(execSql: ExecSql): Promise<boolean> {
  const rows = await execSql(CONTAINER_SEARCH_DIFF_SQL, [
    CONTAINER_SEARCH_TYPE_TEXT,
  ]);
  return rows.length > 0;
}

async function readContainerSearchLiveDiff(
  lockedExecSql: ExecSql,
): Promise<ContainerSearchLiveDiff> {
  const rows = await lockedExecSql(CONTAINER_SEARCH_LIVE_DIFF_SQL, [
    CONTAINER_SEARCH_TYPE_TEXT,
  ]);
  const changes: ContainerSearchDiffRow[] = [];
  for (const row of rows) {
    const containerId = readRowString(row, "container_id");
    if (containerId.length === 0) {
      continue;
    }
    changes.push({
      containerId,
      existing: readStoredContainerSearchRow(row),
      op: readRowString(row, "op") === "delete" ? "delete" : "upsert",
      sourceName: readRowString(row, "source_name"),
    });
  }
  return { changes, ftsTables: readContainerFtsTables(rows[0]) };
}

async function applyContainerSearchDeleteInTransaction(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<ContainerSearchFtsTableName>,
  change: ContainerSearchDiffRow,
): Promise<void> {
  if (!change.existing) {
    return;
  }
  await deleteContainerFtsEntries(execSql, ftsTables, change.existing);
  await execSql(
    `DELETE FROM "${CONTAINER_SEARCH_CONTENT_TABLE}" WHERE container_id = ?`,
    [change.containerId],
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
  change: ContainerSearchDiffRow,
): Promise<void> {
  const { containerId, existing, sourceName } = change;
  const normalizedName = normalizeDocumentSearchText(
    sourceName,
    DOCUMENT_SEARCH_MAX_TITLE_CHARS,
  );
  if (existing) {
    const ftsTablesToUpdate = selectContainerFtsTablesToUpdate(
      ftsTables,
      existing.name !== normalizedName,
      existing.typeText !== CONTAINER_SEARCH_TYPE_TEXT,
    );
    await deleteContainerFtsEntries(execSql, ftsTablesToUpdate, existing);
    await execSql(
      `UPDATE "${CONTAINER_SEARCH_CONTENT_TABLE}"
          SET source_name = ?,
              name = ?,
              type_text = ?
        WHERE container_id = ?`,
      [sourceName, normalizedName, CONTAINER_SEARCH_TYPE_TEXT, containerId],
    );
    await insertContainerFtsEntries(
      execSql,
      ftsTablesToUpdate,
      existing.rowid,
      normalizedName,
      CONTAINER_SEARCH_TYPE_TEXT,
    );
    return;
  }

  const inserted = await execSql(
    `INSERT INTO "${CONTAINER_SEARCH_CONTENT_TABLE}"
       (container_id, source_name, name, type_text)
     VALUES (?, ?, ?, ?)
     RETURNING search_rowid`,
    [containerId, sourceName, normalizedName, CONTAINER_SEARCH_TYPE_TEXT],
  );
  const rowid = inserted[0] ? readNumber(inserted[0], "search_rowid") : null;
  if (rowid === null) {
    throw new Error("Search: the inserted container row returned no rowid.");
  }
  await insertContainerFtsEntries(
    execSql,
    ftsTables,
    rowid,
    normalizedName,
    CONTAINER_SEARCH_TYPE_TEXT,
  );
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
  if (!(await hasContainerSearchDiff(execSql))) {
    return;
  }

  await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        // Read again under the lock; this read also carries what each change
        // needs, so applying one issues only its writes.
        const { changes, ftsTables } =
          await readContainerSearchLiveDiff(lockedExecSql);
        for (const change of changes) {
          if (change.op === "delete") {
            await applyContainerSearchDeleteInTransaction(
              lockedExecSql,
              ftsTables,
              change,
            );
          } else {
            await applyContainerSearchUpsertInTransaction(
              lockedExecSql,
              ftsTables,
              change,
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
