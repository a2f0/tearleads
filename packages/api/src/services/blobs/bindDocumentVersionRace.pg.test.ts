import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import {
  createDocument as createLoroDocument,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { boundBlobIds } from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  bindAttachmentForSession,
  createStagedBindScenario,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { insertDocumentUpdateSpans } from "../../documents/documentUpdateSpans";

/** An edit from a device the uploader has never pulled from. */
async function otherDeviceUpdate(documentId: string) {
  const document = await createLoroDocument(`other-device-${documentId}`);
  const start = encodeVersionVector(document);
  document.getText("text").update("removed the avatar");
  return {
    accessEpoch: 1,
    authorFingerprint: "other-device",
    byteLength: 1,
    documentId,
    encryptedData: "encrypted-other-device-update",
    id: crypto.randomUUID(),
    plaintextHash: "plaintext-other-device-update",
    ...getUpdateVersionVectors(exportUpdatesSince(document, start)),
  };
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a bind queued behind an edit's document head lock sees that edit",
  async () => {
    const { blobId, document, owner, request } =
      await createStagedBindScenario();
    const update = await otherDeviceUpdate(document.id);
    // A sync writer locks the document head, then inserts its update; the
    // edit stays invisible until that transaction commits.
    const edit = await holdPostgresLock(async (tx) => {
      await tx
        .select({ id: accessManifestHeads.id })
        .from(accessManifestHeads)
        .where(
          and(
            eq(accessManifestHeads.objectKind, "document"),
            eq(accessManifestHeads.objectId, document.id),
          ),
        )
        .for("update");
      await tx.insert(documentUpdates).values(update);
      await insertDocumentUpdateSpans(tx, {
        documentId: document.id,
        updates: [update],
      });
    });
    const bound = bindAttachmentForSession(
      owner,
      blobId,
      request,
      "bind-document-version-race",
    ).then(
      () => null,
      (error: unknown) => error,
    );
    try {
      await waitForPostgresLockWait({
        blockerPid: edit.backendPid,
        queryFragment: "access_manifest_heads",
      });
    } finally {
      await edit.release();
    }

    expect(await bound).toMatchObject({
      code: BLOB_MUTATION_ERROR_CODES.attachmentDocumentChanged,
      status: 409,
    });
    expect(await boundBlobIds(document.id)).toEqual([]);
  },
  30_000,
);
