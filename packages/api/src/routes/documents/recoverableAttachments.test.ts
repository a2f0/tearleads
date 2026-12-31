import { expect, mock, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
  blobs,
} from "@tearleads/api-shared/schema";
import { computeBlobContentKeyTargetHash } from "@tearleads/crypto";
import { BlobDownloadResponseSchema } from "@tearleads/validators/operation";
import { ListRecoverableDocumentAttachmentsResponseSchema } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { shareRoot } from "../../../test/helpers/blobs/staleBundleHealKit";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import {
  insertSignedAttachmentBindEvent,
  seedAttachedFixtureBlob,
} from "../../../test/helpers/documents/recoverableAttachmentFixtures";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
  registeredRootDocument,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { blobObjectChunkToStream } from "../../adapters/blobObjectStore";
import { requireAuth } from "../../middleware/session";
import { createDocumentAttachmentsRoute } from "./attachments";

async function statusOf(
  route: ReturnType<typeof createDocumentAttachmentsRoute>,
  path: string,
  headers: Record<string, string>,
): Promise<number> {
  return (await route.request(path, { headers })).status;
}

test("recoverable detached attachment routes require write access and serve only grace-period detached blobs", async () => {
  const { owner, root } = await registeredRoot();
  const reader = await registeredUser();
  const outsider = await registeredUser();

  // Grant read-only access to `reader`.
  const shared = await shareRoot({
    accessLevel: "read",
    owner,
    recipient: reader,
    root,
  });
  const sharedRoot: StoredRootFixture = {
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
    principalPolicies: root.principalPolicies,
  };
  const document = await createDocument({ owner, root: sharedRoot });
  const organizationId = asVerifiedContainerManifest(sharedRoot.bundle).state
    .organizationId;

  const objectBytesByKey = new Map<string, Uint8Array>();
  const runtime = createServiceTestRuntime();
  const createDownloadUrl = mock(
    async (_input: { key: string; expiresIn: number }) => ({
      expiresAt: "2026-10-13T12:05:00.000Z",
      url: "https://storage.test/recoverable?signature=ok",
    }),
  );
  runtime.blobObjectStore = {
    ...runtime.blobObjectStore,
    createDownloadUrl,
    getObjectStream: async (key) => {
      const stored = objectBytesByKey.get(key);
      return stored ? blobObjectChunkToStream(stored) : null;
    },
  };
  const route = createDocumentAttachmentsRoute({ requireAuth, runtime });

  const encryptedBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const seed = (slotId: string, bytes: Uint8Array) =>
    seedAttachedFixtureBlob({
      bytes,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      objectBytesByKey,
      organizationId,
      owner,
      slotId,
    });
  const detach = (bindingId: string, iso: string) =>
    db
      .update(attachmentBindings)
      .set({ detachedAt: new Date(iso) })
      .where(eq(attachmentBindings.id, bindingId));
  const activeBlob = await seed("active-slot", encryptedBytes);
  const detachedOlder = await seed("slot-a", new Uint8Array([9, 8, 7]));
  await detach(detachedOlder.bindingId, "2026-06-01T01:00:00.000Z");
  const detachedNewer = await seed("slot-a", encryptedBytes);
  await detach(detachedNewer.bindingId, "2026-06-01T02:00:00.000Z");

  const ownerHeaders = { Authorization: `Bearer ${owner.token}` };
  const readerHeaders = { Authorization: `Bearer ${reader.token}` };
  const outsiderHeaders = { Authorization: `Bearer ${outsider.token}` };

  const base = `/documents/${document.id}/attachments/recoverable`;
  // Confirm `reader` genuinely holds read access on active attachments.
  expect(
    await statusOf(
      route,
      `/documents/${document.id}/attachments`,
      readerHeaders,
    ),
  ).toBe(200);

  // Negative controls: read-only collaborator and outsider get 403 on all
  // recoverable endpoints without signing download URLs.
  for (const headers of [readerHeaders, outsiderHeaders]) {
    expect(await statusOf(route, base, headers)).toBe(403);
    expect(
      await statusOf(
        route,
        `${base}/${detachedNewer.blobId}/download`,
        headers,
      ),
    ).toBe(403);
    expect(
      await statusOf(route, `${base}/${detachedNewer.blobId}/bytes`, headers),
    ).toBe(403);
  }
  expect(createDownloadUrl).not.toHaveBeenCalled();

  // Writer lists only detached blobs, newest detachment first.
  const listResponse = await route.request(base, { headers: ownerHeaders });
  expect(listResponse.status).toBe(200);
  const listed = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await listResponse.json(),
  ).attachments;
  expect(listed.map((item) => item.blobId)).toEqual([
    detachedNewer.blobId,
    detachedOlder.blobId,
  ]);
  expect(listed[0]?.detachedAt).toBe("2026-06-01T02:00:00.000000Z");

  // Active (non-detached) blobs and blobs detached from another document return 404.
  const otherDoc = await createDocument({ owner, root: sharedRoot });
  const otherBase = `/documents/${otherDoc.id}/attachments/recoverable`;
  for (const path of [
    `${base}/${activeBlob.blobId}/download`,
    `${base}/${activeBlob.blobId}/bytes`,
    `${otherBase}/${detachedNewer.blobId}/download`,
    `${otherBase}/${detachedNewer.blobId}/bytes`,
  ]) {
    expect(await statusOf(route, path, ownerHeaders)).toBe(404);
  }

  // Writer downloads signed metadata and raw encrypted bytes for detached blob.
  const downloadResponse = await route.request(
    `${base}/${detachedNewer.blobId}/download`,
    { headers: ownerHeaders },
  );
  expect(downloadResponse.status).toBe(200);
  expect(downloadResponse.headers.get("Cache-Control")).toBe("no-store");
  expect(
    BlobDownloadResponseSchema.parse(await downloadResponse.json()),
  ).toEqual({
    blobId: detachedNewer.blobId,
    byteLength: encryptedBytes.byteLength,
    sha256: "b".repeat(64),
    source: {
      expiresAt: "2026-10-13T12:05:00.000Z",
      kind: "signed-url",
      url: "https://storage.test/recoverable?signature=ok",
    },
  });
  const bytesResponse = await route.request(
    `${base}/${detachedNewer.blobId}/bytes`,
    { headers: ownerHeaders },
  );
  expect(bytesResponse.status).toBe(200);
  expect(bytesResponse.headers.get("Cache-Control")).toBe("no-store");
  expect(new Uint8Array(await bytesResponse.arrayBuffer())).toEqual(
    encryptedBytes,
  );

  // When the object bytes vanish while the blobs row still exists, `/bytes`
  // returns coded `409 blob_bytes_missing`.
  objectBytesByKey.clear();
  const missingBytesResponse = await route.request(
    `${base}/${detachedNewer.blobId}/bytes`,
    { headers: ownerHeaders },
  );
  expect(missingBytesResponse.status).toBe(409);
  expect(await missingBytesResponse.json()).toEqual({
    code: "blob_bytes_missing",
    error: "Blob bytes not found",
  });

  // Once GC prunes the `blobs` row, it disappears from list and returns 404.
  await db.delete(blobs).where(eq(blobs.id, detachedNewer.blobId));
  const afterPruneList = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await (await route.request(base, { headers: ownerHeaders })).json(),
  ).attachments;
  expect(afterPruneList.map((item) => item.blobId)).toEqual([
    detachedOlder.blobId,
  ]);
  expect(
    await statusOf(
      route,
      `${base}/${detachedNewer.blobId}/download`,
      ownerHeaders,
    ),
  ).toBe(404);
});

test("recoverable listing derives blobKekTargets from latest bundle for later deduplicated bindings", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const objectBytesByKey = new Map<string, Uint8Array>();
  const runtime = createServiceTestRuntime();
  const route = createDocumentAttachmentsRoute({ requireAuth, runtime });

  const original = await seedAttachedFixtureBlob({
    bytes: new Uint8Array([4, 5, 6]),
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    objectBytesByKey,
    organizationId,
    owner,
    slotId: "slot-original",
  });
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date("2026-06-01T01:00:00.000Z") })
    .where(eq(attachmentBindings.id, original.bindingId));

  // Add a later binding on the same blob (simulating content-deduplicated rebind)
  // whose bindingId is NOT in `writeHeader.authorization.activeBindingIds`, and
  // update the blob's content-key bundle targets to include that later binding.
  const laterBindingId = crypto.randomUUID();
  const { eventHash: laterEventHash } = await insertSignedAttachmentBindEvent({
    bindingId: laterBindingId,
    blobId: original.blobId,
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    organizationId,
    owner,
    signedAt: "2026-06-01T03:00:00.000Z",
    slotId: "slot-later",
  });
  await db.insert(attachmentBindings).values({
    attachmentEventHash: laterEventHash,
    blobId: original.blobId,
    detachedAt: new Date("2026-06-01T04:00:00.000Z"),
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    id: laterBindingId,
    slotId: "slot-later",
  });

  const existingTargets = await db
    .select()
    .from(blobContentKeyTargets)
    .where(eq(blobContentKeyTargets.bindingId, original.bindingId));
  const template = existingTargets[0];
  if (!template) throw new Error("Expected existing target row");
  const laterTarget = {
    bindingId: laterBindingId,
    containerId: template.containerId,
    containerKeyEpoch: template.containerKeyEpoch,
    containerKeyEpochId: template.containerKeyEpochId,
    containerManifestHash: template.containerManifestHash,
    documentId: document.id,
  };
  const nextTargetHash = await computeBlobContentKeyTargetHash([laterTarget]);
  await db
    .update(blobContentKeyEpochs)
    .set({ targetHash: nextTargetHash })
    .where(eq(blobContentKeyEpochs.blobId, original.blobId));
  await db
    .delete(blobContentKeyTargets)
    .where(eq(blobContentKeyTargets.bindingId, original.bindingId));
  await db.insert(blobContentKeyTargets).values({
    blobContentKeyEpochId: template.blobContentKeyEpochId,
    bundleTargetHash: nextTargetHash,
    ...laterTarget,
    ...contentKeyEnvelopeFixture("Blob", `wrapped:${laterBindingId}`),
  });

  const response = await route.request(
    `/documents/${document.id}/attachments/recoverable`,
    { headers: { Authorization: `Bearer ${owner.token}` } },
  );
  expect(response.status).toBe(200);
  const listed = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await response.json(),
  ).attachments;
  expect(listed).toHaveLength(1);
  expect(listed[0]?.bindingId).toBe(laterBindingId);
  expect(listed[0]?.blobKekTargets.activeBindingIds).toEqual([laterBindingId]);
  expect(listed[0]?.blobKekTargets.blobKeyTargetHash).toBe(nextTargetHash);
  // Write authorization keeps its original write-time targets because its hash
  // differs from the derived `blobKekTargets`.
  expect(listed[0]?.writeAuthorization.targets).toBeDefined();
  expect(listed[0]?.writeAuthorization.activeBindingIds).toEqual([
    original.bindingId,
  ]);
});
