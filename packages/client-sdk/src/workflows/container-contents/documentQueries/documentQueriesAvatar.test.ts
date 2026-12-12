import { expect, test } from "bun:test";
import { emptyVersionVector } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import type { StoredDocumentRecord } from "../../../data/persistence/documents/types";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { saveTestContainer } from "./documentQueries.testFixtures";
import { createContainerDocumentQueriesFromRuntime } from "./index";

type ExecSql = Parameters<typeof sqlDocumentsPersistence.saveDocument>[0];

function saveContact(
  execSql: ExecSql,
  id: string,
  avatarSlotId: StoredDocumentRecord["avatarSlotId"],
) {
  return sqlDocumentsPersistence.saveDocument(
    execSql,
    {
      accessEpoch: 1,
      ...(avatarSlotId === undefined ? {} : { avatarSlotId }),
      containerId: "root",
      documentId: null,
      documentKind: "contact",
      id,
      snapshotEndVersion: emptyVersionVector(),
      text: id,
      title: id,
    },
    { updatedAt: "2026-12-12T00:00:00.000Z" },
  );
}

function holdBytes(
  execSql: ExecSql,
  localId: string,
  slotId: string,
  detachedAt: string | null = null,
) {
  return execSql(
    `INSERT INTO document_attachment_blob_projection
       (local_id, slot_id, storage_key, mime_type, byte_length, content_sha256,
        updated_at, detached_at)
     VALUES (?, ?, ?, 'image/png', 2048, ?, '2026-12-12T00:00:00.000Z', ?)`,
    [localId, slotId, `blob-${localId}`, "c".repeat(64), detachedAt],
  );
}

test("listed documents carry the avatar their projection chose once its bytes are local", async () => {
  const { close, execSql } = await createTestExecSql(
    "containerContents-document-avatars",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const readModel = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    await saveTestContainer({
      execSql,
      id: "root",
      name: "Root",
      parentId: null,
      timestamp: "2026-12-12T00:00:00.000Z",
    });
    const crop = "avatar-crop:contact-photos:1";
    await saveContact(execSql, "held", crop);
    await holdBytes(execSql, "held", crop);
    // Chosen, but its bytes are not on this device yet, or were detached.
    await saveContact(execSql, "remote", crop);
    await saveContact(execSql, "detached", crop);
    await holdBytes(execSql, "detached", crop, "2026-12-12T00:00:00.000Z");
    await saveContact(execSql, "plain", null);
    await holdBytes(execSql, "plain", crop);

    const avatars = async () => {
      const window = await readModel.listContainerItemWindow({
        containerId: "root",
        limit: 10,
        offset: 0,
        sort: { direction: "asc", key: "name" },
      });
      return Object.fromEntries(
        window.rows.flatMap((row) =>
          row.itemKind === "document" ? [[row.localId, row.avatar]] : [],
        ),
      );
    };

    expect(await avatars()).toEqual({
      detached: null,
      held: {
        byteLength: 2048,
        mimeType: "image/png",
        storageKey: "blob-held",
      },
      plain: null,
      remote: null,
    });

    // A save that did not project the document keeps its avatar; one that
    // projected no avatar removes it.
    await saveContact(execSql, "held", undefined);
    const { held: kept } = await avatars();
    expect(kept).not.toBeNull();
    await saveContact(execSql, "held", null);
    const { held: removed } = await avatars();
    expect(removed).toBeNull();
  } finally {
    close();
  }
});
