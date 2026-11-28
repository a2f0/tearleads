import {
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import { extractStoredDocumentSearchProjection } from "../../../data/documents/documentSearchExtractor";
import { DOCUMENT_SEARCH_INDEX_VERSION } from "../../../data/documents/documentSearchProjection";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  deleteDocumentSearchIndexInTransaction,
  ensureDocumentSearchSchema,
  upsertDocumentSearchIndexInTransaction,
} from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { DOCUMENT_SEARCH_CONTENT_TABLE } from "../../../data/sqlite/schema/documentSearchSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  resolveCanonicalExecSql,
  runSerializedSqlMutation,
  type SqlRow,
} from "../../../data/sqlite/sqlSchema";
import { restorePersistedDocumentContent } from "../historyContent";

const BACKFILL_BATCH_SIZE = 16;

export interface DocumentSearchBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export interface DocumentSearchBackfillOptions {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  readonly onProgress?:
    | ((progress: DocumentSearchBackfillProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DocumentSearchBackfillStatus
  extends DocumentSearchBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

function hiddenKindsSqlList(): string {
  return HIDDEN_DOCUMENT_SUMMARY_KINDS.map(
    (kind) => `'${kind.replaceAll("'", "''")}'`,
  ).join(", ");
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readString(row: SqlRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Hydrated visible documents: excludes remote discovery shells (empty
// snapshot_end_version with a non-null document_id) and hidden system kinds.
const HYDRATED_INDEXABLE_DOCUMENTS_WHERE = `
  d.document_kind NOT IN (${hiddenKindsSqlList()})
  AND NOT EXISTS (
    SELECT 1 FROM documents hydration
    WHERE hydration.app_kind = 'documents'
      AND hydration.local_id = d.local_id
      AND hydration.document_id IS NOT NULL
      AND hydration.snapshot_end_version = ''
  )
`;

async function readSearchIndexCounts(
  execSql: ExecSql,
): Promise<DocumentSearchBackfillProgress> {
  const rows = await execSql(
    `SELECT
       COUNT(*) AS total_count,
       COALESCE(SUM(CASE WHEN s.index_version = ? THEN 1 ELSE 0 END), 0) AS indexed_count
     FROM document_projection d
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = d.local_id
     WHERE ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}`,
    [DOCUMENT_SEARCH_INDEX_VERSION],
  );
  return {
    indexedCount: readNumber(rows[0], "indexed_count"),
    totalCount: readNumber(rows[0], "total_count"),
  };
}

async function listUnindexedCandidateIds(
  execSql: ExecSql,
  afterLocalId: string | null,
): Promise<string[]> {
  const bind: (string | number)[] = [DOCUMENT_SEARCH_INDEX_VERSION];
  const cursorSql = afterLocalId === null ? "" : "AND d.local_id > ?";
  if (afterLocalId !== null) {
    bind.push(afterLocalId);
  }
  bind.push(BACKFILL_BATCH_SIZE);

  const rows = await execSql(
    `SELECT d.local_id AS local_id
     FROM document_projection d
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = d.local_id
     WHERE ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
       AND (s.local_id IS NULL OR s.index_version < ?)
       ${cursorSql}
     ORDER BY d.local_id ASC
     LIMIT ?`,
    bind,
  );
  return rows.flatMap((row) => {
    const localId = readString(row, "local_id");
    return localId ? [localId] : [];
  });
}

async function indexOnePersistedDocument(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly localId: string;
}): Promise<boolean> {
  const { documentProjectors, execSql, localId } = input;
  const history = await sqlDocumentsPersistence.loadHistoryRestoreState(
    execSql,
    localId,
  );
  const doc = await restorePersistedDocumentContent(history).catch(() => null);
  if (!doc) {
    return false;
  }

  let projection: ReturnType<typeof extractStoredDocumentSearchProjection>;
  try {
    projection = extractStoredDocumentSearchProjection(doc, documentProjectors);
  } finally {
    doc.free();
  }

  return runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        const stillExists = await lockedExecSql(
          `SELECT 1 AS present FROM document_projection d
            WHERE d.local_id = ?
              AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
            LIMIT 1`,
          [localId],
        );
        if (stillExists.length === 0) {
          await deleteDocumentSearchIndexInTransaction(lockedExecSql, localId);
          return false;
        }
        const current = await lockedExecSql(
          `SELECT index_version FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" WHERE local_id = ? LIMIT 1`,
          [localId],
        );
        // A concurrent save already wrote the authoritative projection.
        if (
          current[0] &&
          readNumber(current[0], "index_version") >=
            DOCUMENT_SEARCH_INDEX_VERSION
        ) {
          return false;
        }
        if (projection === null) {
          await deleteDocumentSearchIndexInTransaction(lockedExecSql, localId);
          return false;
        }
        await upsertDocumentSearchIndexInTransaction({
          execSql: lockedExecSql,
          indexVersion: DOCUMENT_SEARCH_INDEX_VERSION,
          localId,
          projection,
        });
        return true;
      },
      { behavior: "immediate" },
    ),
  );
}

interface BackfillCallerEntry {
  readonly onProgress?:
    | ((progress: DocumentSearchBackfillProgress) => void)
    | undefined;
  readonly signal: AbortSignal | null;
}

interface ActiveBackfillRun {
  readonly callers: Set<BackfillCallerEntry>;
  readonly promise: Promise<DocumentSearchBackfillStatus>;
}

interface ScopedSearchIndexer {
  activeRun: ActiveBackfillRun | null;
}

const searchIndexersByDatabase = new WeakMap<ExecSql, ScopedSearchIndexer>();

function getOrCreateDocumentSearchIndexer(
  execSql: ExecSql,
): ScopedSearchIndexer {
  const database = resolveCanonicalExecSql(execSql);
  let indexer = searchIndexersByDatabase.get(database);
  if (!indexer) {
    indexer = { activeRun: null };
    searchIndexersByDatabase.set(database, indexer);
  }
  return indexer;
}

function areAllCallersAborted(
  callers: ReadonlySet<BackfillCallerEntry>,
): boolean {
  if (callers.size === 0) {
    return false;
  }
  for (const caller of callers) {
    if (!caller.signal?.aborted) {
      return false;
    }
  }
  return true;
}

async function indexBackfillBatch(input: {
  readonly candidates: ReadonlyArray<string>;
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly shouldAbort: () => boolean;
}): Promise<{
  readonly aborted: boolean;
  readonly indexedInBatch: number;
  readonly lastLocalId: string | null;
}> {
  let indexedInBatch = 0;
  let lastLocalId: string | null = null;
  for (const localId of input.candidates) {
    if (input.shouldAbort()) {
      return { aborted: true, indexedInBatch, lastLocalId };
    }
    lastLocalId = localId;
    const indexed = await indexOnePersistedDocument({
      documentProjectors: input.documentProjectors,
      execSql: input.execSql,
      localId,
    });
    if (indexed) {
      indexedInBatch += 1;
    }
  }
  return { aborted: false, indexedInBatch, lastLocalId };
}

async function runBackfillLoop(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly emitProgress: (progress: DocumentSearchBackfillProgress) => void;
  readonly execSql: ExecSql;
  readonly shouldAbort: () => boolean;
}): Promise<DocumentSearchBackfillStatus> {
  const { documentProjectors, emitProgress, execSql, shouldAbort } = input;
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureDocumentSearchSchema(execSql);
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }

  const initialCounts = await readSearchIndexCounts(execSql);
  if (shouldAbort()) {
    return { ...initialCounts, aborted: true, indexedThisRun: 0 };
  }
  emitProgress(initialCounts);
  if (initialCounts.indexedCount >= initialCounts.totalCount) {
    return { ...initialCounts, aborted: false, indexedThisRun: 0 };
  }

  let afterLocalId: string | null = null;
  let indexedThisRun = 0;
  let indexedCount = initialCounts.indexedCount;
  const totalCount = initialCounts.totalCount;

  for (;;) {
    if (shouldAbort()) {
      return { aborted: true, indexedCount, indexedThisRun, totalCount };
    }
    const candidates = await listUnindexedCandidateIds(execSql, afterLocalId);
    if (candidates.length === 0) {
      break;
    }
    const batchResult = await indexBackfillBatch({
      candidates,
      documentProjectors,
      execSql,
      shouldAbort,
    });
    afterLocalId = batchResult.lastLocalId ?? afterLocalId;
    indexedThisRun += batchResult.indexedInBatch;
    indexedCount = Math.min(
      totalCount,
      indexedCount + batchResult.indexedInBatch,
    );
    if (batchResult.aborted) {
      return { aborted: true, indexedCount, indexedThisRun, totalCount };
    }
    emitProgress({ indexedCount, totalCount });
    if (candidates.length < BACKFILL_BATCH_SIZE) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  const finalCounts = await readSearchIndexCounts(execSql);
  emitProgress(finalCounts);
  return { ...finalCounts, aborted: false, indexedThisRun };
}

/**
 * Lazily ensure and backfill the encrypted local hybrid FTS5 search index for
 * hydrated documents created before search indexing existed or after an index
 * version upgrade. Single-flights per database so concurrent callers share one
 * background pass.
 */
function joinOrStartBackfillRun(params: {
  readonly caller: BackfillCallerEntry;
  readonly documentProjectors:
    | DocumentSearchBackfillOptions["documentProjectors"]
    | undefined;
  readonly execSql: ExecSql;
  readonly indexer: ScopedSearchIndexer;
}): ActiveBackfillRun {
  const { caller, execSql, indexer } = params;
  if (indexer.activeRun) {
    indexer.activeRun.callers.add(caller);
    return indexer.activeRun;
  }

  const callers = new Set<BackfillCallerEntry>([caller]);
  const emitProgress = (progress: DocumentSearchBackfillProgress) => {
    for (const entry of callers) {
      if (!entry.signal?.aborted) {
        entry.onProgress?.(progress);
      }
    }
  };
  const documentProjectors = resolveDocumentProjectorRegistry(
    params.documentProjectors ?? defaultDocumentProjectorRegistry,
  );
  const createdHandle: ActiveBackfillRun = {
    callers,
    promise: Promise.resolve().then(async () => {
      try {
        return await runBackfillLoop({
          documentProjectors,
          emitProgress,
          execSql,
          shouldAbort: () => areAllCallersAborted(callers),
        });
      } finally {
        if (indexer.activeRun === createdHandle) {
          indexer.activeRun = null;
        }
      }
    }),
  };
  indexer.activeRun = createdHandle;
  return createdHandle;
}

export async function backfillDocumentSearchIndex(
  execSql: ExecSql,
  options: DocumentSearchBackfillOptions = {},
): Promise<DocumentSearchBackfillStatus> {
  const indexer = getOrCreateDocumentSearchIndexer(execSql);
  const caller: BackfillCallerEntry = {
    onProgress: options.onProgress,
    signal: options.signal ?? null,
  };

  for (;;) {
    if (options.signal?.aborted) {
      return {
        aborted: true,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      };
    }
    const runHandle = joinOrStartBackfillRun({
      caller,
      documentProjectors: options.documentProjectors,
      execSql,
      indexer,
    });
    let result: DocumentSearchBackfillStatus;
    try {
      result = await runHandle.promise;
    } finally {
      runHandle.callers.delete(caller);
    }
    // If we joined an already-aborting run while this caller stayed active,
    // start a fresh pass instead of returning aborted to a non-aborted caller.
    if (!result.aborted || options.signal?.aborted) {
      return result;
    }
  }
}

export { ensureDocumentSearchSchema };
