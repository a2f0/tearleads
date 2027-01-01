import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobContentKeyEpochs,
  blobContentKeyTargets,
  blobContentWriteHeaders,
  documentContentKeyEpochs,
  documentContentKeyTargets,
  documentContentWriteHeaders,
} from "@tearleads/api-shared/schema";
import {
  createContentKeyRows,
  fixtureHash,
  storedRows,
} from "../test/helpers/accessSchemaRows";

test("document content key schema stores epochs, targets, and write headers through Drizzle", async () => {
  const rows = createContentKeyRows("document");
  const { accessManifestHash, containerKey, targetHash } = rows;
  const { containerManifestHash } = containerKey;
  const { documentId, organizationId, writerUserId } = rows.ids;
  const epoch = {
    id: rows.epochId,
    bundleHash: fixtureHash("document-bundle"),
    documentId,
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: accessManifestHash,
    signedBundle: {
      authorizingManifestHashes: [containerManifestHash],
      contentKeyCommitment: "c".repeat(64),
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: accessManifestHash,
      openingContainerManifestHashes: [containerManifestHash],
      organizationId,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signature: "A".repeat(16),
      signedAt: "2026-12-04T00:00:00.000Z",
      signerDeviceId: "test-device",
      signerKeyFingerprint: fixtureHash("writer-key"),
      signerUserId: writerUserId,
      version: 1,
    },
    targetHash,
  } satisfies typeof documentContentKeyEpochs.$inferInsert;
  const target = {
    documentContentKeyEpochId: rows.epochId,
    ...containerKey,
    ...rows.wrap,
  };
  const header = {
    ...rows.headerRow,
    authorizationTargets: [containerKey],
    updateId: crypto.randomUUID(),
    documentId,
  };

  await db.insert(documentContentKeyEpochs).values(epoch);
  await db.insert(documentContentKeyTargets).values(target);
  await db.insert(documentContentWriteHeaders).values(header);

  expect(
    await storedRows(documentContentKeyEpochs.id, rows.epochId),
  ).toMatchObject([epoch]);
  expect(
    await storedRows(
      documentContentKeyTargets.documentContentKeyEpochId,
      rows.epochId,
    ),
  ).toMatchObject([target]);
  expect(
    await storedRows(
      documentContentWriteHeaders.contentRecordId,
      header.contentRecordId,
    ),
  ).toMatchObject([header]);
});

test("blob content key schema stores epochs, targets, and write headers through Drizzle", async () => {
  const rows = createContentKeyRows("blob");
  const { containerKey, objectId: blobId, targetHash } = rows;
  const { documentId, organizationId } = rows.ids;
  const bindingId = crypto.randomUUID();
  const boundKey = { bindingId, documentId, ...containerKey };
  const epoch = { id: rows.epochId, blobId, contentKeyEpoch: 1, targetHash };
  const target = {
    blobContentKeyEpochId: rows.epochId,
    bundleTargetHash: targetHash,
    ...boundKey,
    ...rows.wrap,
  };
  const header = {
    ...rows.headerRow,
    authorization: {
      activeBindingIds: [bindingId],
      blobId,
      blobAccessManifestHash: rows.accessManifestHash,
      blobKeyTargetHash: targetHash,
      documentManifestHashes: [fixtureHash("document-manifest")],
      linkedContainerKeyEpochIds: [containerKey.containerKeyEpochId],
      linkedContainerManifestHashes: [containerKey.containerManifestHash],
      organizationId,
      targets: [boundKey],
    },
    recordId: crypto.randomUUID(),
    blobId,
  };

  await db.insert(blobContentKeyEpochs).values(epoch);
  await db.insert(blobContentKeyTargets).values(target);
  await db.insert(blobContentWriteHeaders).values(header);

  expect(await storedRows(blobContentKeyEpochs.id, rows.epochId)).toMatchObject(
    [epoch],
  );
  expect(
    await storedRows(blobContentKeyTargets.blobContentKeyEpochId, rows.epochId),
  ).toMatchObject([target]);
  expect(
    await storedRows(
      blobContentWriteHeaders.contentRecordId,
      header.contentRecordId,
    ),
  ).toMatchObject([header]);
});
