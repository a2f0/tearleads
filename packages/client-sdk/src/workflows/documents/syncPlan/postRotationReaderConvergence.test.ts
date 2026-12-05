import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  exportFullHistoryIdentity,
  getImportBlobMetadata,
  getTextValue,
  getUpdateVersionVectors,
  importUpdates,
} from "@tearleads/loro";
import {
  createPendingUpdateRecord,
  createSignedSyncResponseUpdate,
  createSyncResponse,
} from "../../../../test/helpers/data/documentFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { decryptDocumentSyncUpdatesByEpoch } from "../../../data/documents/shared/crypto";
import { buildMaterializedDocumentSyncPlan } from "./syncPlanMaterial";

/**
 * Characterizes the fail-closed client decrypt invariant across mixed epochs:
 * `decryptDocumentSyncUpdatesByEpoch` inspects every update and returns no
 * plaintext unless the whole batch passes. If a batch mixes an update from an
 * epoch the reader can decrypt with one from an epoch it lacks a key for, the
 * entire batch rejects instead of silently advancing around the missing epoch.
 */
test("a reader fails closed when a mixed-epoch batch contains an undecryptable epoch", async () => {
  const { author, contentKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const sourceDocument = await createDocument("post-rotation-readable");
  sourceDocument.getText("text").update("post-rotation readable state");
  sourceDocument.commit();
  const updateBytes = exportAllUpdates(sourceDocument);
  const vectors = getUpdateVersionVectors(updateBytes);

  // An ordinary update encrypted under the epoch the reader holds the key for.
  const materialized = await buildMaterializedDocumentSyncPlan({
    author,
    localVersionVector: null,
    pendingUpdates: [
      createPendingUpdateRecord({
        ...vectors,
        updateData: bytesToBase64(updateBytes),
      }),
    ],
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: secretKey,
    trustedLocalProjection: true,
    writerProjection,
  });
  const response = await createSyncResponse(materialized.plan);
  const newEpoch = materialized.plan.contentKeyEpoch;
  const [readableUpdate, ...otherUpdates] = response.updates;
  if (!readableUpdate || otherUpdates.length > 0) {
    throw new Error("Expected a single served readable update");
  }

  // An update under an epoch the reader cannot unwrap.
  const unreadableEpoch = newEpoch + 1;
  const strandedUpdate = await createSignedSyncResponseUpdate({
    accessManifestHash: materialized.plan.expectedLinkSetManifestHash,
    author,
    contentKeyEpoch: unreadableEpoch,
    id: "550e8400-e29b-41d4-a716-4466554400aa",
    plan: materialized.plan,
    targetHash: materialized.plan.expectedTargetHash,
  });

  // The reader holds ONLY the readable epoch's content key.
  const readerKeysByEpoch = new Map([[newEpoch, contentKey]]);

  // The readable update ALONE decrypts cleanly.
  const readableOnly = await decryptDocumentSyncUpdatesByEpoch({
    contentKeysByEpoch: readerKeysByEpoch,
    documentId: materialized.plan.documentId,
    organizationId: materialized.plan.organizationId,
    updates: [readableUpdate],
  });
  expect(readableOnly).toHaveLength(1);
  const [decryptedReadable] = readableOnly;
  if (!decryptedReadable) {
    throw new Error("Expected decrypted readable update data");
  }
  expect(getImportBlobMetadata(decryptedReadable.updateData).mode).toBe(
    "update",
  );
  const newcomer = await createDocument("post-rotation-newcomer");
  importUpdates(newcomer, [decryptedReadable.updateData]);
  expect(getTextValue(newcomer)).toBe("post-rotation readable state");
  expect(encodeVersionVector(newcomer)).toBe(
    encodeVersionVector(sourceDocument),
  );
  expect(exportFullHistoryIdentity(newcomer)).toBe(
    exportFullHistoryIdentity(sourceDocument),
  );

  // The mixed batch rejects on the undecryptable sibling and yields no
  // plaintext, so the reader cannot advance around the missing epoch.
  await expect(
    decryptDocumentSyncUpdatesByEpoch({
      contentKeysByEpoch: readerKeysByEpoch,
      documentId: materialized.plan.documentId,
      organizationId: materialized.plan.organizationId,
      updates: [strandedUpdate, readableUpdate],
    }),
  ).rejects.toThrow("Document content key missing for sync update epoch");
});
