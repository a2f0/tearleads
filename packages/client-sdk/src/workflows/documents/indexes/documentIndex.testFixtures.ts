import { bytesToBase64 } from "@tearleads/encoding";
import { encodeVersionVector, exportUpdatesSince } from "@tearleads/loro";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { saveTestContainer } from "../../container-contents/documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
  type TestLoroDoc,
} from "../../container-contents/search/searchDocuments.testFixtures";

export const INDEX_TEST_UPDATED_AT = "2026-08-01T00:00:00.000Z";

export type IndexStatement =
  | "calendar-fts"
  | "calendar-index"
  | "calendar-items"
  | "container-content"
  | "container-diff"
  | "container-fts"
  | "entry-state"
  | "other"
  | "schema-probe"
  | "search-content"
  | "search-fts"
  | "transaction";

function classify(sql: string): IndexStatement {
  const text = sql.replace(/\s+/gu, " ").trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)\b/iu.test(text)) return "transaction";
  if (text.includes("AS live_version")) return "entry-state";
  if (text.includes("'delete' AS op")) return "container-diff";
  if (text.includes("sqlite_master")) return "schema-probe";
  if (/^INSERT INTO "document_search_fts_/u.test(text)) return "search-fts";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) "document_search_content"/u.test(text))
    return "search-content";
  if (/^INSERT INTO "document_calendar_items_fts_/u.test(text))
    return "calendar-fts";
  if (/^(INSERT INTO|DELETE FROM) "document_calendar_items"/u.test(text))
    return "calendar-items";
  if (/^(INSERT INTO|DELETE FROM) "document_calendar_index"/u.test(text))
    return "calendar-index";
  if (/^INSERT INTO "container_search_fts_/u.test(text)) return "container-fts";
  if (
    /^(INSERT INTO|UPDATE|DELETE FROM) "container_search_content"/u.test(text)
  )
    return "container-content";
  return "other";
}

/** Records what each statement of `run` was, in order. */
export function recordingExecSql(execSql: ExecSql) {
  const statements: string[] = [];
  const recording = ((
    sql: string,
    bind?: Parameters<ExecSql>[1],
    options?: { rowMode?: "object" | "array" },
  ) => {
    statements.push(sql);
    return execSql(sql, bind, options);
  }) as ExecSql;
  const record = async <T>(run: () => Promise<T>) => {
    statements.length = 0;
    const value = await run();
    const kinds = statements.map(classify);
    const commit = kinds.lastIndexOf("transaction");
    const begin = kinds.lastIndexOf("transaction", commit - 1);
    return {
      /** Statements between the last transaction's BEGIN and COMMIT. */
      inWriteTransaction: begin < 0 ? [] : kinds.slice(begin + 1, commit),
      kinds,
      total: statements.length,
      value,
    };
  };
  return { execSql: recording, record };
}

export async function saveIndexTestRoot(execSql: ExecSql): Promise<void> {
  await ensureSearchTestSchemas(execSql);
  await saveTestContainer({
    execSql,
    id: "root-1",
    name: "Root",
    parentId: null,
    timestamp: INDEX_TEST_UPDATED_AT,
  });
}

export async function saveIndexTestDocument(
  execSql: ExecSql,
  localId: string,
  doc: TestLoroDoc,
  documentKind = "note",
): Promise<void> {
  await createPersistedDocument({
    containerId: "root-1",
    doc,
    documentKind,
    execSql,
    localId,
    projectSearch: false,
    title: localId,
    updatedAt: INDEX_TEST_UPDATED_AT,
  });
}

/** Commits `edit` as a local update, advancing `snapshot_end_version`. */
export async function editIndexTestDocument(
  execSql: ExecSql,
  localId: string,
  doc: TestLoroDoc,
  edit: () => void,
): Promise<void> {
  const record = await sqlDocumentsPersistence.loadDocument(execSql, localId);
  if (!record) {
    throw new Error(`Expected persisted ${localId}`);
  }
  const before = encodeVersionVector(doc);
  edit();
  doc.commit();
  await sqlDocumentsPersistence.commitDocumentMutation(
    execSql,
    {
      acceptedPendingUpdateIds: [],
      document: { ...record, snapshotEndVersion: encodeVersionVector(doc) },
      expectedRecord: record,
      historyUpdateOrigin: "local",
      historyUpdates: [bytesToBase64(exportUpdatesSince(doc, before))],
      settleAcceptedPendingOnConflict: false,
      updatedAt: "2026-08-02T00:00:00.000Z",
    },
    async () => undefined,
  );
}
