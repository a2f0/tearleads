import { and, eq, getTableColumns, lte, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  DEFAULT_DOCUMENT_KIND,
  DOCUMENTS_APP_KIND,
} from "../../../documents/documentConstants";
import {
  deriveStoredDocumentTitle,
  type StoredDocumentKind,
} from "../../../documents/documentKinds";
import { serializeDocumentSyncPullContinuation } from "../../../documents/shared/sync/pullContinuation";
import { normalizeEffectiveAccessLevel } from "../../../keying/accessLevel";
import {
  documentProjection,
  documentProjectionText,
} from "../../../sqlite/schema/documentProjectionSchema";
import { documents } from "../../../sqlite/schema/documentRecordSchema";
import {
  sqliteBatches as chunks,
  sqliteInsertBatchSize,
} from "../../../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../../../sqlite/sqliteUpsert";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import type { DocumentScope } from "../records";
import { CLEARED_DOCUMENT_SYNC_FAILURE } from "../records/documentSyncFailurePersistence";
import type { StoredDocumentRecord } from "../types";
import { saveDocumentAvatarProjections } from "./documentAvatarProjectionRows";
import {
  getProjectionDocumentKind,
  getProjectionIcon,
  getProjectionText,
  getProjectionTitle,
  getProjectionUpdatedAt,
} from "./documentProjectionRows";

export function getDocumentScope(localId: string): DocumentScope {
  return {
    appKind: DOCUMENTS_APP_KIND,
    localId,
  };
}

export async function hasDocumentRow(
  execSql: ExecSql,
  localId: string,
): Promise<boolean> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const rows = await db
    .select({ localId: documents.localId })
    .from(documents)
    .where(
      and(
        eq(documents.appKind, DOCUMENTS_APP_KIND),
        eq(documents.localId, localId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

function toDocumentRecordRow(input: {
  document: StoredDocumentRecord;
  updatedAt: string;
}) {
  const { document, updatedAt } = input;
  return {
    appKind: DOCUMENTS_APP_KIND,
    localId: document.id,
    documentId: document.documentId,
    recoveryGeneration: document.recoveryGeneration ?? 0,
    recoveryDocumentId: document.documentId
      ? null
      : (document.recoveryDocumentId ?? null),
    snapshotEndVersion: document.snapshotEndVersion,
    accessEpoch: document.accessEpoch,
    accessStateHash: document.accessStateHash ?? null,
    effectiveAccessLevel: normalizeEffectiveAccessLevel(
      document.effectiveAccessLevel,
    ),
    lastCommitLsn: document.lastCommitLsn ?? null,
    documentManifestBundle: document.documentManifestBundle ?? null,
    contentKeyBundle: document.contentKeyBundle ?? null,
    documentKekTargets: document.documentKekTargets ?? null,
    // Only touch the outgoing-delta marker when the caller manages it. Callers
    // that leave it undefined (e.g. discovery upserts, registration bootstrap)
    // must not clobber a marker a device-first deferRemoteSync write persisted.
    ...(document.pendingBaseVersion === undefined
      ? {}
      : { pendingBaseVersion: document.pendingBaseVersion }),
    ...(document.pullContinuation === undefined
      ? {}
      : {
          pullContinuation: serializeDocumentSyncPullContinuation(
            document.pullContinuation,
          ),
        }),
    updatedAt,
  };
}

async function saveDocumentProjectionRows(input: {
  attachmentNames?: string | undefined;
  document: StoredDocumentRecord;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}): Promise<void> {
  const { document, tx, updatedAt } = input;
  const projectionRow = {
    localId: document.id,
    documentId: document.documentId,
    containerId: document.containerId,
    documentKind: document.documentKind ?? DEFAULT_DOCUMENT_KIND,
    icon: document.icon && document.icon.length > 0 ? document.icon : null,
    title: document.title ?? deriveStoredDocumentTitle(document.text),
    updatedAt,
  };
  await tx
    .insert(documentProjection)
    .values(projectionRow)
    .onConflictDoUpdate({
      target: documentProjection.localId,
      set: projectionRow,
    })
    .run();

  const projectionTextRow = {
    localId: document.id,
    text: document.text,
    ...(input.attachmentNames === undefined
      ? {}
      : { attachmentNames: input.attachmentNames }),
  };
  await tx
    .insert(documentProjectionText)
    .values(projectionTextRow)
    .onConflictDoUpdate({
      target: documentProjectionText.localId,
      set: projectionTextRow,
    })
    .run();
  await saveDocumentAvatarProjections(tx, [document]);
}

export async function createDocumentRowsIfAbsent(input: {
  attachmentNames?: string | undefined;
  document: StoredDocumentRecord;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}): Promise<boolean> {
  const { document, tx, updatedAt } = input;
  const documentRow = toDocumentRecordRow({ document, updatedAt });
  const inserted = await tx
    .insert(documents)
    .values(documentRow)
    .onConflictDoNothing({
      target: [documents.appKind, documents.localId],
    })
    .returning({ localId: documents.localId });
  if (inserted.length === 0) {
    return false;
  }

  await saveDocumentProjectionRows(input);
  return true;
}

const CLEARED_RESTORED_FROM_BACKUP_SQL = sql<number>`CASE WHEN ${documents.syncFailureCode} = 'remotely_purged' THEN ${documents.restoredFromBackup} ELSE 0 END`;

export async function saveDocumentRows(input: {
  attachmentNames?: string | undefined;
  /** Clears `restored_from_backup` once the server proves the document is live. */
  clearRestoredFromBackup?: boolean;
  /** Clears the recorded sync failure in the same guarded upsert. */
  clearSyncFailure?: boolean;
  document: StoredDocumentRecord;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}): Promise<boolean> {
  const { document, tx, updatedAt } = input;
  const clearRestored =
    input.clearRestoredFromBackup === true || input.clearSyncFailure === true;
  const baseRow = toDocumentRecordRow({ document, updatedAt });
  const documentRow = {
    ...baseRow,
    ...(input.clearSyncFailure ? CLEARED_DOCUMENT_SYNC_FAILURE : {}),
  };
  const conflictSet = {
    ...baseRow,
    ...(clearRestored
      ? { restoredFromBackup: CLEARED_RESTORED_FROM_BACKUP_SQL }
      : {}),
    ...(input.clearSyncFailure
      ? {
          syncFailureAttemptedAt: sql<
            string | null
          >`CASE WHEN ${documents.syncFailureCode} = 'remotely_purged' THEN ${documents.syncFailureAttemptedAt} ELSE NULL END`,
          syncFailureCode: sql<
            string | null
          >`CASE WHEN ${documents.syncFailureCode} = 'remotely_purged' THEN ${documents.syncFailureCode} ELSE NULL END`,
          syncFailureMessage: sql<
            string | null
          >`CASE WHEN ${documents.syncFailureCode} = 'remotely_purged' THEN ${documents.syncFailureMessage} ELSE NULL END`,
        }
      : {}),
  };
  // The recovery-generation fence rides on the upsert: a stored row from a
  // newer recovery generation is left untouched and returns no row, so a
  // stale writer skips the projection writes without a separate read.
  const saved = await tx
    .insert(documents)
    .values(documentRow)
    .onConflictDoUpdate({
      target: [documents.appKind, documents.localId],
      set: conflictSet,
      setWhere: lte(
        documents.recoveryGeneration,
        documentRow.recoveryGeneration,
      ),
    })
    .returning({ localId: documents.localId });
  if (saved.length === 0) {
    return false;
  }
  await saveDocumentProjectionRows(input);
  return true;
}

type UpsertRow = Record<string, unknown>;

/** A `set` clause that applies each conflicting row's own proposed values. */
function excludedSet(
  columns: Record<string, SQLiteColumn>,
  row: UpsertRow,
): Record<string, SQL> {
  const set: Record<string, SQL> = {};
  for (const key of Object.keys(row)) {
    const column = columns[key];
    if (!column) throw new Error(`Unknown upsert column ${key}`);
    set[key] = excludedValue(column);
  }
  return set;
}

// A row that omits an optional column leaves it untouched on update, so
// rows are grouped by their column shape and each shape gets its own set.
function documentRowsByColumnShape(
  entries: ReadonlyArray<{ document: StoredDocumentRecord; updatedAt: string }>,
): Map<string, ReturnType<typeof toDocumentRecordRow>[]> {
  const shapes = new Map<string, ReturnType<typeof toDocumentRecordRow>[]>();
  for (const entry of entries) {
    const row = toDocumentRecordRow(entry);
    const shape = Object.keys(row).join(",");
    shapes.set(shape, [...(shapes.get(shape) ?? []), row]);
  }
  return shapes;
}

function batchDocumentConflictSet(
  columns: Record<string, SQLiteColumn>,
  row: UpsertRow,
  clearRestoredFromBackup: boolean | undefined,
): Record<string, SQL> {
  const set = excludedSet(columns, row);
  return clearRestoredFromBackup
    ? { ...set, restoredFromBackup: CLEARED_RESTORED_FROM_BACKUP_SQL }
    : set;
}

/**
 * `saveDocumentRows` for documents with DISTINCT local ids, as multi-row
 * statements: one fenced documents upsert per chunk and row shape, then the
 * projection and text upserts for the rows the fence let through. Returns
 * those local ids; a row the recovery-generation fence skips returns no row,
 * exactly as the single-row upsert does.
 */
export async function saveDocumentRowsBatch(input: {
  clearRestoredFromBackup?: boolean;
  entries: ReadonlyArray<{ document: StoredDocumentRecord; updatedAt: string }>;
  tx: ClientSQLiteTransactionScope;
}): Promise<Set<string>> {
  const { entries, tx } = input;
  const documentColumns: Record<string, SQLiteColumn> =
    getTableColumns(documents);
  const shapes = documentRowsByColumnShape(entries);
  const saved = new Set<string>();
  for (const rows of shapes.values()) {
    const [first] = rows;
    if (!first) continue;
    const set = batchDocumentConflictSet(
      documentColumns,
      first,
      input.clearRestoredFromBackup,
    );
    for (const chunk of chunks(rows, sqliteInsertBatchSize(documents))) {
      const returned = await tx
        .insert(documents)
        .values(chunk)
        .onConflictDoUpdate({
          target: [documents.appKind, documents.localId],
          set,
          setWhere: lte(
            documents.recoveryGeneration,
            excludedValue(documents.recoveryGeneration),
          ),
        })
        .returning({ localId: documents.localId });
      for (const row of returned) saved.add(row.localId);
    }
  }

  const savedEntries = entries.filter((entry) => saved.has(entry.document.id));
  const projectionRows = savedEntries.map(({ document, updatedAt }) => ({
    localId: document.id,
    documentId: document.documentId,
    containerId: document.containerId,
    documentKind: document.documentKind ?? DEFAULT_DOCUMENT_KIND,
    icon: document.icon && document.icon.length > 0 ? document.icon : null,
    title: document.title ?? deriveStoredDocumentTitle(document.text),
    updatedAt,
  }));
  const [firstProjection] = projectionRows;
  if (firstProjection) {
    const set = excludedSet(
      getTableColumns(documentProjection),
      firstProjection,
    );
    for (const chunk of chunks(
      projectionRows,
      sqliteInsertBatchSize(documentProjection),
    )) {
      await tx
        .insert(documentProjection)
        .values(chunk)
        .onConflictDoUpdate({ target: documentProjection.localId, set })
        .run();
    }
  }
  const textRows = savedEntries.map(({ document }) => ({
    localId: document.id,
    text: document.text,
  }));
  const [firstText] = textRows;
  if (firstText) {
    const set = excludedSet(getTableColumns(documentProjectionText), firstText);
    for (const chunk of chunks(
      textRows,
      sqliteInsertBatchSize(documentProjectionText),
    )) {
      await tx
        .insert(documentProjectionText)
        .values(chunk)
        .onConflictDoUpdate({ target: documentProjectionText.localId, set })
        .run();
    }
  }
  await saveDocumentAvatarProjections(
    tx,
    savedEntries.map(({ document }) => document),
  );
  return saved;
}

function didStoredDocumentContentChange(
  existing: Pick<
    StoredDocumentRecord,
    "documentKind" | "icon" | "snapshotEndVersion" | "text" | "title"
  > | null,
  next: Pick<
    StoredDocumentRecord,
    "documentKind" | "icon" | "snapshotEndVersion" | "text" | "title"
  >,
): boolean {
  return (
    existing === null ||
    existing.documentKind !== (next.documentKind ?? DEFAULT_DOCUMENT_KIND) ||
    (existing.icon || null) !== (next.icon || null) ||
    existing.snapshotEndVersion !== next.snapshotEndVersion ||
    existing.text !== next.text ||
    existing.title !== (next.title ?? deriveStoredDocumentTitle(next.text))
  );
}

export async function resolveDocumentSaveTimestamp(input: {
  document: StoredDocumentRecord;
  options?: { updatedAt?: string } | undefined;
  tx: ClientSQLiteTransactionScope;
}): Promise<string> {
  const { document, options, tx } = input;
  if (options?.updatedAt) {
    return options.updatedAt;
  }

  // One read for the stored row and its projection; the projection columns
  // are not nullable, so they are null exactly when the projection is absent.
  const [existing] = await tx
    .select({
      snapshotEndVersion: documents.snapshotEndVersion,
      documentKind: documentProjection.documentKind,
      icon: documentProjection.icon,
      text: documentProjectionText.text,
      title: documentProjection.title,
      updatedAt: documentProjection.updatedAt,
    })
    .from(documents)
    .leftJoin(
      documentProjection,
      eq(documentProjection.localId, documents.localId),
    )
    .leftJoin(
      documentProjectionText,
      eq(documentProjectionText.localId, documentProjection.localId),
    )
    .where(
      and(
        eq(documents.appKind, DOCUMENTS_APP_KIND),
        eq(documents.localId, document.id),
      ),
    )
    .limit(1);
  return documentSaveTimestampFrom(
    existing
      ? {
          projection:
            existing.documentKind != null &&
            existing.title != null &&
            existing.updatedAt != null
              ? {
                  documentKind: existing.documentKind,
                  icon: existing.icon,
                  text: existing.text,
                  title: existing.title,
                  updatedAt: existing.updatedAt,
                }
              : null,
          snapshotEndVersion: existing.snapshotEndVersion,
        }
      : null,
    document,
  );
}

/**
 * The save timestamp from rows already read in the saving transaction: the
 * stored time survives only when the content is unchanged.
 */
export function documentSaveTimestampFrom(
  existing: {
    projection: {
      documentKind: StoredDocumentKind;
      icon: string | null;
      text: string | null;
      title: string;
      updatedAt: string;
    } | null;
    snapshotEndVersion: string;
  } | null,
  document: StoredDocumentRecord,
): string {
  const existingProjection = existing?.projection ?? undefined;
  const now = new Date().toISOString();
  return didStoredDocumentContentChange(
    existing
      ? {
          documentKind: getProjectionDocumentKind(existingProjection),
          icon: getProjectionIcon(existingProjection),
          snapshotEndVersion: existing.snapshotEndVersion,
          text: getProjectionText(existingProjection),
          title: getProjectionTitle(existingProjection),
        }
      : null,
    document,
  )
    ? now
    : getProjectionUpdatedAt(existingProjection) || now;
}
