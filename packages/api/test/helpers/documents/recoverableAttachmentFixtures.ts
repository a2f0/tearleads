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
import type { TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { resolveCurrentBlobKekTargets } from "../../../src/access/read/blobKekTargets";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";

function randomHexHash(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function insertFixtureBlobRow(input: {
  readonly byteLength: number;
  readonly organizationId: string;
  readonly sha256: string;
}): Promise<{ readonly id: string; readonly storageKey: string }> {
  const storageKey = `organizations/${input.organizationId}/blob-stages/${crypto.randomUUID()}`;
  const [blob] = await db
    .insert(blobs)
    .values({
      byteLength: input.byteLength,
      sha256: input.sha256,
      storageKey,
    })
    .returning({ id: blobs.id });
  if (!blob) throw new Error("Failed to insert fixture blob");
  return { id: blob.id, storageKey };
}

export async function insertSignedAttachmentBindEvent(input: {
  readonly bindingId: string;
  readonly blobId: string;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly signedAt: string;
  readonly slotId: string;
}): Promise<{
  readonly eventHash: string;
  readonly signerKeyFingerprint: string;
}> {
  const body: AttachmentBindAccessEventBody = {
    bindingId: input.bindingId,
    blobId: input.blobId,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    eventType: "attachment.bind",
    expectedBindingId: null,
    slotId: input.slotId,
  };
  const signerKeyFingerprint = await toFingerprint(
    input.owner.signing.signingPublicKey,
  );
  const unsignedEvent: UnsignedAccessEvent = {
    bodyHash: await computeAccessEventBodyHash(
      body as unknown as KeyingCanonicalJson,
    ),
    dependencyManifestHashes: [input.documentManifestHash],
    eventId: crypto.randomUUID(),
    eventType: "attachment.bind",
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: input.organizationId,
    previousManifestHash: null,
    signedAt: input.signedAt,
    signerDeviceId: "test-device",
    signerKeyFingerprint,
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
  return { eventHash, signerKeyFingerprint };
}

export async function insertFixtureBlobWriteHeader(input: {
  readonly blobId: string;
  readonly ciphertextHash: string;
  readonly currentTargets: Awaited<
    ReturnType<typeof resolveCurrentBlobKekTargets>
  >;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly signedAt: string;
  readonly signerKeyFingerprint: string;
}): Promise<void> {
  const writeHeader: WriteHeader = {
    accessManifestHash: input.currentTargets.blobAccessManifestHash,
    ciphertextHash: input.ciphertextHash,
    contentKeyEpoch: 1,
    contentRecordId: input.blobId,
    dependencyManifestHashes: [],
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    metadataHash: "metadata-hash",
    nonceDomainHash: randomHexHash(),
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: input.organizationId,
    signature: "signature",
    signedAt: input.signedAt,
    targetHash: input.currentTargets.blobKeyTargetHash,
    version: 1,
    writerDeviceId: "test-device",
    writerKeyFingerprint: input.signerKeyFingerprint,
    writerUserId: input.owner.userId,
  };
  await db.insert(blobContentWriteHeaders).values({
    authorization: input.currentTargets,
    blobId: input.blobId,
    contentKeyEpoch: 1,
    contentRecordId: input.blobId,
    header: writeHeader,
    headerHash: randomHexHash(),
    nonceDomainHash: writeHeader.nonceDomainHash,
    organizationId: input.organizationId,
    recordId: input.blobId,
  });
}

async function insertBlobEpochAndWriteHeader(input: {
  readonly blobId: string;
  readonly ciphertextHash: string;
  readonly owner: TestUser;
  readonly signedAt: string;
  readonly signerKeyFingerprint: string;
}) {
  const currentTargets = await resolveCurrentBlobKekTargets(input.blobId, db);
  const [epoch] = await db
    .insert(blobContentKeyEpochs)
    .values({
      blobId: input.blobId,
      contentKeyEpoch: 1,
      targetHash: currentTargets.blobKeyTargetHash,
    })
    .returning({ id: blobContentKeyEpochs.id });
  if (!epoch) throw new Error("Failed to insert blob content-key epoch");
  await insertFixtureBlobWriteHeader({
    blobId: input.blobId,
    ciphertextHash: input.ciphertextHash,
    currentTargets,
    organizationId: currentTargets.organizationId,
    owner: input.owner,
    signedAt: input.signedAt,
    signerKeyFingerprint: input.signerKeyFingerprint,
  });
  return { currentTargets, epochId: epoch.id };
}

export async function seedAttachedFixtureBlob(input: {
  readonly bytes: Uint8Array;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly objectBytesByKey: Map<string, Uint8Array>;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly slotId: string;
}) {
  const { id: blobId, storageKey } = await insertFixtureBlobRow({
    byteLength: input.bytes.byteLength,
    organizationId: input.organizationId,
    sha256: "b".repeat(64),
  });
  input.objectBytesByKey.set(storageKey, input.bytes);

  const bindingId = crypto.randomUUID();
  const signedAt = "2026-06-01T00:00:00.000Z";
  const { eventHash, signerKeyFingerprint } =
    await insertSignedAttachmentBindEvent({
      bindingId,
      blobId,
      documentId: input.documentId,
      documentManifestHash: input.documentManifestHash,
      organizationId: input.organizationId,
      owner: input.owner,
      signedAt,
      slotId: input.slotId,
    });
  await db.insert(attachmentBindings).values({
    attachmentEventHash: eventHash,
    blobId,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    id: bindingId,
    slotId: input.slotId,
  });

  const { currentTargets, epochId } = await insertBlobEpochAndWriteHeader({
    blobId,
    ciphertextHash: "b".repeat(64),
    owner: input.owner,
    signedAt,
    signerKeyFingerprint,
  });
  await db.insert(blobContentKeyTargets).values(
    currentTargets.targets.map((target) => ({
      blobContentKeyEpochId: epochId,
      bundleTargetHash: currentTargets.blobKeyTargetHash,
      ...target,
      ...contentKeyEnvelopeFixture(
        "Blob",
        `wrapped:${target.bindingId}:${target.containerId}`,
      ),
    })),
  );

  return { bindingId, blobId, storageKey };
}

export async function seedBulkDetachedRecoverableBindings(input: {
  readonly baseMs: number;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly noiseCount: number;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly sha256: string;
  readonly signedAt: string;
}) {
  const blob = await insertFixtureBlobRow({
    byteLength: 10,
    organizationId: input.organizationId,
    sha256: input.sha256,
  });
  const targetBindingId = crypto.randomUUID();
  const { eventHash, signerKeyFingerprint } =
    await insertSignedAttachmentBindEvent({
      bindingId: targetBindingId,
      blobId: blob.id,
      documentId: input.documentId,
      documentManifestHash: input.documentManifestHash,
      organizationId: input.organizationId,
      owner: input.owner,
      signedAt: input.signedAt,
      slotId: "slot-target",
    });

  // Insert active binding briefly to derive valid blob KEK targets, then detach.
  await db.insert(attachmentBindings).values({
    attachmentEventHash: eventHash,
    blobId: blob.id,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    id: targetBindingId,
    slotId: "slot-target",
  });
  const { currentTargets, epochId } = await insertBlobEpochAndWriteHeader({
    blobId: blob.id,
    ciphertextHash: input.sha256,
    owner: input.owner,
    signedAt: input.signedAt,
    signerKeyFingerprint,
  });
  const templateTarget = currentTargets.targets[0];
  if (!templateTarget) throw new Error("Expected blob KEK target");

  const noiseIds = Array.from({ length: input.noiseCount }, () =>
    crypto.randomUUID(),
  );
  await db.insert(attachmentBindings).values(
    noiseIds.map((id, index) => ({
      attachmentEventHash: eventHash,
      blobId: blob.id,
      detachedAt: new Date(input.baseMs - index * 1000),
      documentId: input.documentId,
      documentManifestHash: input.documentManifestHash,
      id,
      slotId: "slot-flood",
    })),
  );
  // Make the target binding the oldest detachment (#noiseCount + 1).
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date(input.baseMs - (input.noiseCount + 1) * 1000) })
    .where(eq(attachmentBindings.id, targetBindingId));

  const insertTargetsForBindings = async (bindingIds: readonly string[]) => {
    await db.insert(blobContentKeyTargets).values(
      bindingIds.map((bindingId) => ({
        ...templateTarget,
        ...contentKeyEnvelopeFixture("Blob", `wrapped:${bindingId}`),
        bindingId,
        blobContentKeyEpochId: epochId,
        bundleTargetHash: currentTargets.blobKeyTargetHash,
      })),
    );
  };
  await insertTargetsForBindings([targetBindingId, ...noiseIds]);

  return {
    blob,
    eventHash,
    insertTargetsForBindings,
    targetBindingId,
  };
}
