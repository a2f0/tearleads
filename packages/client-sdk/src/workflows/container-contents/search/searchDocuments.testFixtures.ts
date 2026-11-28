import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { addDocumentAttachments } from "../../../data/documents/documentContent";
import { initializeStoredDocumentKind } from "../../../data/documents/documentKinds";
import { extractStoredDocumentSearchProjection } from "../../../data/documents/documentSearchExtractor";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentSearchSchema";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../containerPersistence";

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
  const searchProjection =
    input.projectSearch === false
      ? undefined
      : extractStoredDocumentSearchProjection(input.doc);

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
      searchProjection,
      updatedAt: input.updatedAt,
    },
    async () => undefined,
  );
}

export async function assertFtsIntegrity(execSql: ExecSql): Promise<void> {
  await execSql(
    `INSERT INTO "${DOCUMENT_SEARCH_FTS_WORD_TABLE}"("${DOCUMENT_SEARCH_FTS_WORD_TABLE}") VALUES('integrity-check')`,
  );
  await execSql(
    `INSERT INTO "${DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE}"("${DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE}") VALUES('integrity-check')`,
  );
}
