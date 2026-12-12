import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { createContainerDocumentQueriesFromRuntime } from "../documentQueries/index";
import { searchLocalDocuments } from "./searchDocuments";
import {
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "./searchDocuments.testFixtures";

const AVATAR = {
  byteLength: 2048,
  mimeType: "image/png",
  storageKey: "blob-held",
};

test("search rows and document summaries carry a held avatar", async () => {
  const { close, execSql } = await createTestExecSql("search-avatars");
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root",
      name: "Home",
      parentId: null,
      timestamp: "2026-12-12T00:00:00.000Z",
    });
    for (const [localId, title] of [
      ["held", "Alpha"],
      ["plain", "Beta"],
    ] as const) {
      const doc = await createNoteDoc({ title });
      await createPersistedDocument({
        containerId: "root",
        doc,
        documentId: `doc-${localId}`,
        execSql,
        localId,
        title,
        updatedAt: "2026-12-12T00:00:00.000Z",
      });
      doc.free();
    }
    await execSql(
      `INSERT INTO document_avatar_projection (local_id, slot_id)
       VALUES ('held', 'contact-photos:1')`,
    );
    await execSql(
      `INSERT INTO document_attachment_blob_projection
         (local_id, slot_id, storage_key, mime_type, byte_length,
          content_sha256, updated_at)
       VALUES ('held', 'contact-photos:1', ?, ?, ?, ?, ?)`,
      [
        AVATAR.storageKey,
        AVATAR.mimeType,
        AVATAR.byteLength,
        "c".repeat(64),
        "2026-12-12T00:00:00.000Z",
      ],
    );

    const results = await searchLocalDocuments({
      allowEmptyQuery: true,
      execSql,
      query: "",
      scope: { kind: "global", trashContainerIds: [] },
      visibleSystemSlots: [],
    });
    const avatars = Object.fromEntries(
      results.rows.flatMap((row) =>
        row.itemKind === "document" ? [[row.localId, row.avatar]] : [],
      ),
    );
    expect(avatars).toEqual({ held: AVATAR, plain: undefined });

    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    const held = await queries.loadDocumentSummary("held");
    const plain = await queries.loadDocumentSummary("plain");
    expect(held?.avatar).toEqual(AVATAR);
    expect(plain && "avatar" in plain).toBe(false);
    // The summary a container's placed row uses (Favorites' path) too.
    const linked = await queries.loadContainerDocumentSummary({
      containerId: "root",
      documentId: "doc-held",
    });
    expect(linked?.avatar).toEqual(AVATAR);
  } finally {
    close();
  }
});
