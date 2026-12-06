import { expect, mock, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
  blobContentWriteHeaders,
  blobs,
} from "@tearleads/api-shared/schema";
import {
  type AttachmentBindAccessEventBody,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  type KeyingCanonicalJson,
  signAccessEvent,
  toFingerprint,
  type UnsignedAccessEvent,
  type WriteHeader,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { BlobDownloadResponseSchema } from "@tearleads/validators/operation";
import {
  isContainerMutationResponse,
  ListRecoverableDocumentAttachmentsResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { blobObjectChunkToStream } from "../../adapters/blobObjectStore";
import { requireAuth } from "../../middleware/session";
import { routeApp } from "../../routeApp";
import { createDocumentAttachmentsRoute } from "./attachments";

function randomHash(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function seedAttachedBlob(input: {
  readonly bytes: Uint8Array;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly objectBytesByKey: Map<string, Uint8Array>;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly slotId: string;
}) {
  const storageKey = `organizations/${input.organizationId}/blob-stages/${crypto.randomUUID()}`;
  input.objectBytesByKey.set(storageKey, input.bytes);
  const [blob] = await db
    .insert(blobs)
    .values({
      byteLength: input.bytes.byteLength,
      sha256: "b".repeat(64),
      storageKey,
    })
    .returning({ id: blobs.id });
  if (!blob) throw new Error("Failed to create fixture blob");

  const bindingId = crypto.randomUUID();
  const body: AttachmentBindAccessEventBody = {
    bindingId,
    blobId: blob.id,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    eventType: "attachment.bind",
    expectedBindingId: null,
    slotId: input.slotId,
  };
  const unsignedEvent: UnsignedAccessEvent = {
    bodyHash: await computeAccessEventBodyHash(
      body as unknown as KeyingCanonicalJson,
    ),
    dependencyManifestHashes: [input.documentManifestHash],
    eventId: crypto.randomUUID(),
    eventType: "attachment.bind",
    objectId: blob.id,
    objectKind: "blob",
    organizationId: input.organizationId,
    previousManifestHash: null,
    signedAt: "2026-06-01T00:00:00.000Z",
    signerDeviceId: "test-device",
    signerKeyFingerprint: await toFingerprint(
      input.owner.signing.signingPublicKey,
    ),
    signerUserId: input.owner.userId,
    version: 1,
  };
  const signedEvent = await signAccessEvent(
    unsignedEvent,
    input.owner.signing.signingPrivateKey,
  );
  const eventHash = await computeAccessEventHash(signedEvent);
  await db.insert(accessEvents).values({
    ...signedEvent,
    body: body as unknown as KeyingCanonicalJson,
    eventHash,
    signedAt: new Date(signedEvent.signedAt),
  });
  await db.insert(attachmentBindings).values({
    attachmentEventHash: eventHash,
    blobId: blob.id,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    id: bindingId,
    slotId: input.slotId,
  });

  const currentTargets = await resolveCurrentBlobKekTargets(blob.id, db);
  const [epoch] = await db
    .insert(blobContentKeyEpochs)
    .values({
      blobId: blob.id,
      contentKeyEpoch: 1,
      targetHash: currentTargets.blobKeyTargetHash,
    })
    .returning({ id: blobContentKeyEpochs.id });
  if (!epoch) throw new Error("Failed to create blob content-key epoch");
  await db.insert(blobContentKeyTargets).values(
    currentTargets.targets.map((target) => ({
      blobContentKeyEpochId: epoch.id,
      bundleTargetHash: currentTargets.blobKeyTargetHash,
      ...target,
      ...contentKeyEnvelopeFixture(
        "Blob",
        `wrapped:${target.bindingId}:${target.containerId}`,
      ),
    })),
  );
  const writeHeader: WriteHeader = {
    accessManifestHash: currentTargets.blobAccessManifestHash,
    ciphertextHash: "b".repeat(64),
    contentKeyEpoch: 1,
    contentRecordId: blob.id,
    dependencyManifestHashes: [],
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    metadataHash: "metadata-hash",
    nonceDomainHash: randomHash(),
    objectId: blob.id,
    objectKind: "blob",
    organizationId: currentTargets.organizationId,
    signature: "signature",
    signedAt: "2026-06-01T00:00:00.000Z",
    targetHash: currentTargets.blobKeyTargetHash,
    version: 1,
    writerDeviceId: "test-device",
    writerKeyFingerprint: unsignedEvent.signerKeyFingerprint,
    writerUserId: input.owner.userId,
  };
  await db.insert(blobContentWriteHeaders).values({
    authorization: currentTargets,
    blobId: blob.id,
    contentKeyEpoch: 1,
    contentRecordId: blob.id,
    header: writeHeader,
    headerHash: randomHash(),
    nonceDomainHash: writeHeader.nonceDomainHash,
    organizationId: currentTargets.organizationId,
    recordId: blob.id,
  });

  return { bindingId, blobId: blob.id, storageKey };
}

test("recoverable detached attachment routes require write access and serve only grace-period detached blobs", async () => {
  const owner = createTestUser();
  const reader = createTestUser();
  const outsider = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(reader);
  await registerAndAuthenticate(outsider);

  const root = await bootstrapRoot(owner);

  // Grant read-only access to `reader`.
  const shareRequest = await buildContainerGrantRequest({
    accessLevel: "read",
    parentKekState: null,
    previous: root.bundle,
    previousContainerPath: [root.bundle],
    previousKekState: root.kekState,
    recipient: reader,
    signer: owner,
  });
  const shareResponse = await routeApp.request(
    `/containers/${root.kekState.containerId}/share`,
    {
      body: JSON.stringify(shareRequest),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(shareResponse.status).toBe(200);
  const shared = await shareResponse.json();
  if (!isContainerMutationResponse(shared)) {
    throw new Error("Expected container mutation response");
  }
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
  const activeBlob = await seedAttachedBlob({
    bytes: encryptedBytes,
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    objectBytesByKey,
    organizationId,
    owner,
    slotId: "active-slot",
  });
  const detachedOlder = await seedAttachedBlob({
    bytes: new Uint8Array([9, 8, 7]),
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    objectBytesByKey,
    organizationId,
    owner,
    slotId: "slot-a",
  });
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date("2026-06-01T01:00:00.000Z") })
    .where(eq(attachmentBindings.id, detachedOlder.bindingId));

  const detachedNewer = await seedAttachedBlob({
    bytes: encryptedBytes,
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    objectBytesByKey,
    organizationId,
    owner,
    slotId: "slot-a",
  });
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date("2026-06-01T02:00:00.000Z") })
    .where(eq(attachmentBindings.id, detachedNewer.bindingId));

  const ownerHeaders = { Authorization: `Bearer ${owner.token}` };
  const readerHeaders = { Authorization: `Bearer ${reader.token}` };
  const outsiderHeaders = { Authorization: `Bearer ${outsider.token}` };

  // Confirm `reader` genuinely holds read access on active attachments.
  expect(
    (
      await route.request(`/documents/${document.id}/attachments`, {
        headers: readerHeaders,
      })
    ).status,
  ).toBe(200);

  // Negative controls: read-only collaborator and outsider get 403 on all
  // recoverable endpoints without signing download URLs.
  for (const headers of [readerHeaders, outsiderHeaders]) {
    expect(
      (
        await route.request(
          `/documents/${document.id}/attachments/recoverable`,
          { headers },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await route.request(
          `/documents/${document.id}/attachments/recoverable/${detachedNewer.blobId}/download`,
          { headers },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await route.request(
          `/documents/${document.id}/attachments/recoverable/${detachedNewer.blobId}/bytes`,
          { headers },
        )
      ).status,
    ).toBe(403);
  }
  expect(createDownloadUrl).not.toHaveBeenCalled();

  // Writer lists only detached blobs, newest detachment first.
  const listResponse = await route.request(
    `/documents/${document.id}/attachments/recoverable`,
    { headers: ownerHeaders },
  );
  expect(listResponse.status).toBe(200);
  const listed = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await listResponse.json(),
  );
  expect(listed.map((item) => item.blobId)).toEqual([
    detachedNewer.blobId,
    detachedOlder.blobId,
  ]);
  expect(listed[0]?.detachedAt).toBe("2026-06-01T02:00:00.000Z");

  // Active (non-detached) blob returns 404 on recoverable download/bytes.
  expect(
    (
      await route.request(
        `/documents/${document.id}/attachments/recoverable/${activeBlob.blobId}/download`,
        { headers: ownerHeaders },
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await route.request(
        `/documents/${document.id}/attachments/recoverable/${activeBlob.blobId}/bytes`,
        { headers: ownerHeaders },
      )
    ).status,
  ).toBe(404);

  // Writer downloads signed metadata and raw encrypted bytes for detached blob.
  const downloadResponse = await route.request(
    `/documents/${document.id}/attachments/recoverable/${detachedNewer.blobId}/download`,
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
    `/documents/${document.id}/attachments/recoverable/${detachedNewer.blobId}/bytes`,
    { headers: ownerHeaders },
  );
  expect(bytesResponse.status).toBe(200);
  expect(bytesResponse.headers.get("Cache-Control")).toBe("no-store");
  expect(new Uint8Array(await bytesResponse.arrayBuffer())).toEqual(
    encryptedBytes,
  );

  // Once GC prunes the `blobs` row, it disappears from list and returns 404.
  await db.delete(blobs).where(eq(blobs.id, detachedNewer.blobId));
  const afterPruneList = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await (
      await route.request(`/documents/${document.id}/attachments/recoverable`, {
        headers: ownerHeaders,
      })
    ).json(),
  );
  expect(afterPruneList.map((item) => item.blobId)).toEqual([
    detachedOlder.blobId,
  ]);
  expect(
    (
      await route.request(
        `/documents/${document.id}/attachments/recoverable/${detachedNewer.blobId}/download`,
        { headers: ownerHeaders },
      )
    ).status,
  ).toBe(404);
});
