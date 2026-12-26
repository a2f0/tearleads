import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { blobs, documents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { runBehindDocumentUpdateLock } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import { loadBlobDereferencedAt } from "../../../../test/helpers/blobWorkflows/mutationFixtures";
import { finalizeAttachmentMutation } from "./finalizeAttachmentMutation";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "attachment finalization starts the blob grace clock after projection locks",
  async () => {
    const blobId = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    await db.insert(documents).values({
      createdByFingerprint: "attachment-finalization-timestamp",
      id: documentId,
    });
    await db.insert(blobs).values({
      byteLength: 1,
      id: blobId,
      sha256: `sha256:${blobId}`,
      storageKey: `blob-object:${blobId}`,
    });

    try {
      const { blockerReleasedAt } = await runBehindDocumentUpdateLock({
        bypassedMessage: "Attachment finalization bypassed the document lock",
        documentId,
        startContender: () =>
          db.transaction((tx) =>
            finalizeAttachmentMutation({
              dereferencedBlobId: blobId,
              documentId,
              executor: tx,
              linkedContainerIds: [],
            }),
          ),
      });

      const dereferencedAt = await loadBlobDereferencedAt(blobId);
      expect(dereferencedAt).toBeInstanceOf(Date);
      expect(dereferencedAt?.getTime()).toBeGreaterThanOrEqual(
        blockerReleasedAt - 20,
      );
    } finally {
      await db.delete(blobs).where(eq(blobs.id, blobId));
      await db.delete(documents).where(eq(documents.id, documentId));
    }
  },
  15_000,
);
