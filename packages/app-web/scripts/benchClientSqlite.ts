import {
  clientSQLiteSchema,
  createExecSql,
  createSQLiteRuntime,
  defineSqlTableSchema,
  type ExecSql,
  ensureSqlTables,
} from "@tearleads/client-sdk/sqlite";
import {
  type BrowserMemorySnapshot,
  measureBatchedOps,
  measureOps,
  probeWorkerMemory,
  readPageJsHeap,
} from "./benchClientMemory";
import {
  readDocumentViaSqliteWorker,
  saveDocumentViaSqliteWorker,
  searchDocumentsHybridViaSqliteWorker,
} from "./benchClientSqliteOps";

interface SqliteColdInitParams {
  readonly dbName: string;
  readonly key: string;
  readonly workerUrl: string;
}

interface SqliteWorkloadParams extends SqliteColdInitParams {
  readonly seedDocuments: number;
  readonly warmupOps: number;
  readonly queryOps: number;
  readonly txOps: number;
  readonly probeMemory: boolean;
}

// These 2 FTS5 DDLs and 3 history/projection-text table schemas mirror
// package-private definitions in @tearleads/client-sdk (documentRecordSchema,
// documentProjectionSchema, documentSearchSchema) that are not re-exported from
// @tearleads/client-sdk/sqlite.
const QUERY_BATCH_SIZE = 20;

const DOCUMENT_SEARCH_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

const DOCUMENT_SEARCH_FTS_TRIGRAM_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_trigram" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)`;

const DOCUMENT_HISTORY_CHECKPOINTS_TABLE = {
  name: "document_history_checkpoints",
  createSql: `CREATE TABLE IF NOT EXISTS "document_history_checkpoints" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "snapshot" TEXT NOT NULL,
  "end_version_vector" TEXT NOT NULL,
  "revision" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id")
)`,
};

const DOCUMENT_HISTORY_UPDATES_TABLE = {
  name: "document_history_updates",
  createSql: `CREATE TABLE IF NOT EXISTS "document_history_updates" (
  "id" TEXT PRIMARY KEY,
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "update_data" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "update_id" TEXT,
  "partial_start_version_vector" TEXT,
  "partial_end_version_vector" TEXT,
  "rekey_count" INTEGER NOT NULL DEFAULT 0
)`,
  indexes: [
    `CREATE INDEX IF NOT EXISTS "document_history_updates_scope_created_idx" ON "document_history_updates" ("app_kind", "local_id", "created_at")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "document_history_updates_update_id_idx" ON "document_history_updates" ("update_id") WHERE "update_id" IS NOT NULL`,
  ],
};

const DOCUMENT_PROJECTION_TEXT_TABLE = {
  name: "document_projection_text",
  createSql: `CREATE TABLE IF NOT EXISTS "document_projection_text" (
  "local_id" TEXT PRIMARY KEY,
  "text" TEXT NOT NULL,
  "attachment_names" TEXT
)`,
  indexes: [
    `CREATE INDEX IF NOT EXISTS "document_projection_text_missing_names_idx" ON "document_projection_text" ("local_id") WHERE "attachment_names" IS NULL`,
  ],
};

const ALL_CLIENT_TABLES = [
  ...Object.values(clientSQLiteSchema).map((table) =>
    defineSqlTableSchema(table),
  ),
  DOCUMENT_HISTORY_CHECKPOINTS_TABLE,
  DOCUMENT_HISTORY_UPDATES_TABLE,
  DOCUMENT_PROJECTION_TEXT_TABLE,
];

async function openAndMigrateSqlite(
  params: SqliteColdInitParams,
  captureWorker: boolean,
): Promise<{
  readonly runtime: ReturnType<typeof createSQLiteRuntime>;
  readonly execSql: ExecSql;
  readonly getWorker: () => Worker | null;
  readonly openMs: number;
  readonly migrateMs: number;
  readonly tableCount: number;
  readonly restoreWorkerGlobal: () => void;
}> {
  let capturedWorker: Worker | null = null;
  const originalWorker = globalThis.Worker;
  let restored = false;
  const restoreWorkerGlobal = () => {
    if (!restored && captureWorker) {
      restored = true;
      globalThis.Worker = originalWorker;
    }
  };
  if (captureWorker) {
    globalThis.Worker = class extends originalWorker {
      constructor(url: string | URL, opts?: WorkerOptions) {
        super(url, opts);
        capturedWorker = this;
      }
    };
  }

  try {
    const openStart = performance.now();
    const runtime = createSQLiteRuntime({ workerUrl: params.workerUrl });
    await runtime.client.init({
      cipher: "chacha20",
      dbName: params.dbName,
      key: params.key,
      persistence: "opfs-sahpool",
    });
    const execSql = createExecSql(runtime.client);
    await execSql("SELECT count(*) FROM sqlite_master");
    const openMs = performance.now() - openStart;

    const migrateStart = performance.now();
    await ensureSqlTables(execSql, ALL_CLIENT_TABLES);
    await execSql(DOCUMENT_SEARCH_FTS_WORD_DDL);
    await execSql(DOCUMENT_SEARCH_FTS_TRIGRAM_DDL);
    const migrateMs = performance.now() - migrateStart;

    const countRows = await execSql(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'document_search_fts_*_*'",
    );
    const rawCount = countRows[0] ? Reflect.get(countRows[0], "cnt") : 0;
    const tableCount = Number(rawCount);
    return {
      runtime,
      execSql,
      getWorker: () => capturedWorker,
      openMs,
      migrateMs,
      tableCount,
      restoreWorkerGlobal,
    };
  } catch (error) {
    restoreWorkerGlobal();
    throw error;
  }
}

async function runColdInit(params: SqliteColdInitParams) {
  const { runtime, openMs, migrateMs, tableCount, restoreWorkerGlobal } =
    await openAndMigrateSqlite(params, false);
  try {
    return {
      openMs,
      migrateMs,
      totalMs: openMs + migrateMs,
      tableCount,
    };
  } finally {
    restoreWorkerGlobal();
    await runtime.deleteData();
  }
}

async function seedBenchContainer(
  execSql: ExecSql,
  containerId: string,
  organizationId: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await execSql(
    `INSERT INTO containers
       (id, organization_id, parent_id, metadata_document_id, system_slot, display_name, icon, effective_access_level, root_lane_member, local_created_at, local_updated_at, server_created_at, server_updated_at)
     VALUES (?, ?, NULL, NULL, NULL, 'Benchmark Workspace', NULL, 'admin', 1, ?, ?, NULL, NULL)
     ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, local_updated_at = excluded.local_updated_at`,
    [containerId, organizationId, nowIso, nowIso],
  );
}

async function seedAndWarmupSqlite(
  execSql: ExecSql,
  containerId: string,
  organizationId: string,
  params: SqliteWorkloadParams,
): Promise<string[]> {
  await seedBenchContainer(execSql, containerId, organizationId);
  const docIds: string[] = [];
  for (let i = 0; i < params.seedDocuments; i += 1) {
    const localId = `doc-bench-${String(i).padStart(3, "0")}`;
    docIds.push(localId);
    await saveDocumentViaSqliteWorker(execSql, {
      containerId,
      localId,
      organizationId,
      text: `Cross-browser benchmark payload number ${i} with searchable keyword alpha-token.`,
      title: `Benchmark Note ${i}`,
    });
  }
  for (let i = 0; i < params.warmupOps; i += 1) {
    const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
    await execSql(
      "SELECT id, organization_id, parent_id, display_name, effective_access_level, local_created_at, local_updated_at FROM containers WHERE id = ?",
      [containerId],
    );
    await execSql(
      "SELECT local_id, document_id, document_kind, title, updated_at FROM document_projection WHERE container_id = ? ORDER BY updated_at DESC, local_id ASC",
      [containerId],
    );
    await readDocumentViaSqliteWorker(execSql, targetId);
    await searchDocumentsHybridViaSqliteWorker(execSql, 25);
    await saveDocumentViaSqliteWorker(execSql, {
      containerId,
      localId: targetId,
      organizationId,
      text: `Warmup update ${i} with searchable keyword alpha-token.`,
      title: `Warmup Note ${i}`,
    });
  }
  return docIds;
}

async function runWorkload(params: SqliteWorkloadParams) {
  const { runtime, execSql, restoreWorkerGlobal } = await openAndMigrateSqlite(
    params,
    false,
  );
  const containerId = "ctr-bench-root";
  const organizationId = "org-bench";

  try {
    const docIds = await seedAndWarmupSqlite(
      execSql,
      containerId,
      organizationId,
      params,
    );
    const indexedLookup = await measureBatchedOps(
      params.queryOps,
      QUERY_BATCH_SIZE,
      async () => {
        const rows = await execSql(
          "SELECT id, organization_id, parent_id, display_name, effective_access_level, local_created_at, local_updated_at FROM containers WHERE id = ?",
          [containerId],
        );
        if (rows.length !== 1) {
          throw new Error("getContainer query returned empty result");
        }
      },
    );
    const listDocuments = await measureBatchedOps(
      params.queryOps,
      QUERY_BATCH_SIZE,
      async () => {
        const rows = await execSql(
          "SELECT local_id, document_id, document_kind, title, updated_at FROM document_projection WHERE container_id = ? ORDER BY updated_at DESC, local_id ASC",
          [containerId],
        );
        if (rows.length < params.seedDocuments) {
          throw new Error(
            "listDocuments query returned fewer rows than seeded",
          );
        }
      },
    );
    const searchDocuments = await measureBatchedOps(
      params.queryOps,
      QUERY_BATCH_SIZE,
      async () => {
        const ids = await searchDocumentsHybridViaSqliteWorker(execSql, 25);
        if (ids.length === 0) {
          throw new Error("searchDocuments query returned no matches");
        }
      },
    );
    const readDocument = await measureBatchedOps(
      params.queryOps,
      QUERY_BATCH_SIZE,
      async (i) => {
        const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
        const doc = await readDocumentViaSqliteWorker(execSql, targetId);
        if (doc.localId !== targetId) {
          throw new Error("readDocument returned unexpected document");
        }
      },
    );
    const saveDocumentTx = await measureOps(params.txOps, async (i) => {
      const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
      await saveDocumentViaSqliteWorker(execSql, {
        containerId,
        localId: targetId,
        organizationId,
        text: `Transaction revision ${i} for ${targetId} with searchable keyword alpha-token.`,
        title: `Updated Benchmark Note ${i}`,
      });
    });

    return {
      indexedLookup,
      listDocuments,
      searchDocuments,
      readDocument,
      saveDocumentTx,
    };
  } finally {
    restoreWorkerGlobal();
    await runtime.deleteData();
  }
}

let activeMemoryCleanup: (() => Promise<void>) | null = null;

async function runMemoryPass(
  params: SqliteWorkloadParams,
): Promise<BrowserMemorySnapshot> {
  if (activeMemoryCleanup) {
    await activeMemoryCleanup();
    activeMemoryCleanup = null;
  }
  const { runtime, execSql, getWorker, restoreWorkerGlobal } =
    await openAndMigrateSqlite(params, true);
  activeMemoryCleanup = async () => {
    restoreWorkerGlobal();
    await runtime.deleteData();
  };
  const containerId = "ctr-bench-root";
  const organizationId = "org-bench";
  try {
    await seedBenchContainer(execSql, containerId, organizationId);
    for (let i = 0; i < params.seedDocuments; i += 1) {
      await saveDocumentViaSqliteWorker(execSql, {
        containerId,
        localId: `doc-mem-${String(i).padStart(3, "0")}`,
        organizationId,
        text: `Memory footprint payload ${i} with searchable keyword alpha-token.`,
        title: `Memory Note ${i}`,
      });
    }
    await execSql(
      "SELECT local_id, document_id, document_kind, title, updated_at FROM document_projection WHERE container_id = ? ORDER BY updated_at DESC, local_id ASC",
      [containerId],
    );
    await readDocumentViaSqliteWorker(execSql, "doc-mem-000");
    await searchDocumentsHybridViaSqliteWorker(execSql, 25);

    const workerMem = await probeWorkerMemory(getWorker());
    const pageMem = readPageJsHeap();
    return {
      ...workerMem,
      pageJsHeapUsedBytes: pageMem.used,
      pageJsHeapTotalBytes: pageMem.total,
    };
  } catch (error) {
    const cleanup = activeMemoryCleanup;
    activeMemoryCleanup = null;
    await cleanup?.().catch(() => undefined);
    throw error;
  }
}

async function cleanupMemoryPass(): Promise<void> {
  const cleanup = activeMemoryCleanup;
  activeMemoryCleanup = null;
  if (cleanup) {
    await cleanup();
  }
}

Reflect.set(globalThis, "__tearleadsSqliteBench", {
  cleanupMemoryPass,
  runColdInit,
  runMemoryPass,
  runWorkload,
});
document.querySelector("output")?.replaceChildren("SQLite benchmark ready");
