import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { addDocumentAttachments } from "../../../data/documents/documentContent";
import { initializeStoredDocumentKind } from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { readRowString } from "../../../data/sqlite/rows/sqlRowReaders";
import {
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  CONTAINER_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/containerSearchSchema";
import {
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentSearchSchema";
import type {
  ExecSql,
  SqlBind,
  SqlRowMode,
} from "../../../data/sqlite/sqlSchema";
import { backfillDocumentSearchIndex } from "../../documents/search/documentSearchBackfill";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import type {
  DocumentSearchContainerRow,
  DocumentSearchDocumentRow,
  DocumentSearchResultRow,
} from "./searchTypes";

export function searchRowId(row: DocumentSearchResultRow): string {
  return row.itemKind === "container" ? row.id : row.localId;
}

export function expectDocumentRow(
  row: DocumentSearchResultRow | undefined,
): DocumentSearchDocumentRow {
  if (row?.itemKind !== "document") {
    throw new Error(
      `Expected document search row, got ${row?.itemKind ?? "undefined"}`,
    );
  }
  return row;
}

export function expectContainerRow(
  row: DocumentSearchResultRow | undefined,
): DocumentSearchContainerRow {
  if (row?.itemKind !== "container") {
    throw new Error(
      `Expected container search row, got ${row?.itemKind ?? "undefined"}`,
    );
  }
  return row;
}

export type TestLoroDoc = Awaited<ReturnType<typeof createDocument>>;

export async function ensureSearchTestSchemas(execSql: ExecSql): Promise<void> {
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
}

export async function createNoteDoc(input: {
  readonly attachmentNames?: ReadonlyArray<string>;
  readonly body?: string;
  readonly title: string;
}): Promise<TestLoroDoc> {
  const doc = await createDocument("search-test-peer");
  initializeStoredDocumentKind(doc, "note");
  const text = doc.getText("text");
  const content = input.body ? `${input.title}\n${input.body}` : input.title;
  text.insert(0, content);
  if (input.attachmentNames && input.attachmentNames.length > 0) {
    addDocumentAttachments(
      doc,
      input.attachmentNames.map((name, index) => ({
        byteLength: 1024,
        contentSha256: `${index}`.repeat(64).slice(0, 64),
        mimeType: "application/pdf",
        name,
        order: index,
        slotId: `slot-${index}`,
      })),
    );
  }
  doc.commit();
  return doc;
}

export async function createPersistedDocument(input: {
  readonly containerId: string;
  readonly doc: TestLoroDoc;
  readonly documentId?: string | null;
  readonly documentKind?: string;
  readonly execSql: ExecSql;
  readonly localId: string;
  readonly projectSearch?: boolean;
  readonly title: string;
  readonly updatedAt: string;
}): Promise<void> {
  const checkpointBytes = bytesToBase64(exportFullHistorySnapshot(input.doc));
  const checkpointEndVersion = encodeVersionVector(input.doc);

  await sqlDocumentsPersistence.createDocumentWithHistoryCheckpoint(
    input.execSql,
    {
      accessEpoch: 1,
      containerId: input.containerId,
      documentId: input.documentId ?? null,
      documentKind: input.documentKind ?? "note",
      id: input.localId,
      snapshotEndVersion: checkpointEndVersion,
      text: input.title,
      title: input.title,
    },
    {
      endVersionVector: checkpointEndVersion,
      snapshot: checkpointBytes,
    },
    {
      updatedAt: input.updatedAt,
    },
    async () => undefined,
  );
  if (input.projectSearch !== false) {
    await backfillDocumentSearchIndex(input.execSql);
  }
}

export async function assertFtsIntegrity(execSql: ExecSql): Promise<void> {
  const existing = new Set(
    (
      await execSql(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?)`,
        [
          DOCUMENT_SEARCH_FTS_WORD_TABLE,
          DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
          CONTAINER_SEARCH_FTS_WORD_TABLE,
          CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
        ],
      )
    ).map((row) => readRowString(row, "name")),
  );
  for (const table of [
    DOCUMENT_SEARCH_FTS_WORD_TABLE,
    DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  ]) {
    await execSql(
      `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
    );
  }
  for (const table of [
    CONTAINER_SEARCH_FTS_WORD_TABLE,
    CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  ]) {
    if (existing.has(table)) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
  }
}

/**
 * Holds the first backfill run just after it lists its candidates, so a
 * document saved meanwhile is one that run will not index.
 */
export function holdAfterCandidateListing(execSql: ExecSql) {
  let release = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = (): void => undefined;
  const listed = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let held = false;
  const gated = (async (
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ) => {
    const rows = await execSql(sql, bind, options);
    if (!held && sql.includes("ORDER BY d.local_id ASC")) {
      held = true;
      reached();
      await opened;
    }
    return rows;
  }) as ExecSql;
  return { gated, listed, release };
}
