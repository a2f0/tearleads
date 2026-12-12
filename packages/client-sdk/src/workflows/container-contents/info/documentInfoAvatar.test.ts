import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { loadDocumentInfo } from "./documentInfo";

const unexpected = (what: string) => async () => {
  throw new Error(`Unexpected ${what}.`);
};

test("document info carries the avatar a list shows, once its bytes are held", async () => {
  const { close, execSql } = await createTestExecSql(
    "containerContents-document-info-avatar",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(execSql, {
      accessEpoch: 1,
      avatarSlotId: "contact-photos:1",
      containerId: "container-1",
      documentId: null,
      documentKind: "contact",
      id: "contact-1",
      snapshotEndVersion: "",
      text: "Ada",
      title: "Ada",
    });
    const info = () =>
      loadDocumentInfo({
        apiClient: {
          getDocumentEditAttribution: unexpected("attribution fetch"),
          getDocumentWriterProjection: unexpected("projection fetch"),
          listDocumentAttachments: unexpected("attachment fetch"),
          listDocumentEditAttributionRanges: async () => null,
        },
        execSql,
        localId: "contact-1",
        reportSecurityIncident: async () => undefined,
        remoteInfoMode: "if-synced",
      });

    // Chosen, but its bytes are not on this device yet.
    expect((await info()).local.avatar).toBeUndefined();

    await sqlDocumentsPersistence.saveLocalAttachment(execSql, {
      blobId: "blob-1",
      byteLength: 34,
      contentSha256: "0".repeat(64),
      detachedAt: null,
      localId: "contact-1",
      mimeType: "image/png",
      slotId: "contact-photos:1",
      storageKey: "storage-1",
    });
    expect((await info()).local.avatar).toEqual({
      byteLength: 34,
      mimeType: "image/png",
      storageKey: "storage-1",
    });
  } finally {
    close();
  }
});
