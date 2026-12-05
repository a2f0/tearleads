import { expect, test } from "bun:test";
import {
  type AccessEvent,
  BLOB_CHUNK_SIZE_BYTES,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  signWriteHeader,
  toFingerprint,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import {
  createFixtureBinding,
  createUploadedAttachmentFixture,
  stagedBindingSummary,
} from "../../../../test/helpers/workflows/blobHydration";
import { prepareBlobEncryption } from "../../../data/blobs/attachments/crypto";
import {
  type BlobBytes,
  createBlobByteSource,
} from "../../../data/blobs/blobContracts";
import { readWriteHeader } from "../../../data/documents/shared/readers";

test("decryptDocumentAttachmentBlob accepts the signed write-time authorization after blob targets advance", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const binding = createFixtureBinding(fixture);
  const originalEnvelope = binding.contentKeyBundle.targets[0];
  if (!originalEnvelope || !binding.blobKekTargets) {
    throw new Error("Expected blob target fixture");
  }
  const secondBindingId = "550e8400-e29b-41d4-a716-446655440562";
  const secondEnvelope = {
    ...originalEnvelope,
    bindingId: secondBindingId,
  };
  const targets = [originalEnvelope, secondEnvelope].map((target) => ({
    bindingId: target.bindingId,
    containerId: target.containerId,
    containerKeyEpoch: target.containerKeyEpoch,
    containerKeyEpochId: target.containerKeyEpochId,
    containerManifestHash: target.containerManifestHash,
    documentId: target.documentId,
  }));
  const targetHash = await computeBlobContentKeyTargetHash(targets);
  const currentTargets = {
    ...binding.blobKekTargets,
    activeBindingIds: [binding.bindingId, secondBindingId],
    blobKeyTargetHash: targetHash,
    targets,
  };
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    version: 1,
    activeBindingIds: currentTargets.activeBindingIds,
    blobId: currentTargets.blobId,
    blobKeyTargetHash: currentTargets.blobKeyTargetHash,
    documentManifestHashes: currentTargets.documentManifestHashes,
    linkedContainerKeyEpochIds: currentTargets.linkedContainerKeyEpochIds,
    linkedContainerManifestHashes: currentTargets.linkedContainerManifestHashes,
    organizationId: currentTargets.organizationId,
  });

  const advancedBinding = {
    ...binding,
    blobKekTargets: { ...currentTargets, blobAccessManifestHash },
    contentKeyBundle: {
      ...binding.contentKeyBundle,
      targetHash,
      targets: [originalEnvelope, secondEnvelope],
    },
    writeAuthorization: binding.blobKekTargets,
  };
  const blobs = createBlobAttachmentServiceFixture({
    api: {},
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });
  const decryptInput = {
    binding: advancedBinding,
    encryptedBytes: fixture.stagedBlob.encryptedBytes,
    expectedDocumentId: fixture.writerProjection.documentId,
    expectedSlotId: fixture.attachment.slotId,
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    writerProjection: fixture.writerProjection,
  };
  const decrypted = await blobs.decryptDocumentAttachmentBlob(decryptInput);

  expect(Array.from(decrypted)).toEqual(Array.from(fixture.bytes));
  // Deliberately corrupt the runtime envelope without a compatibility adapter.
  const legacyBinding = structuredClone(advancedBinding);
  Reflect.deleteProperty(legacyBinding, "writeAuthorization");
  await expect(
    blobs.decryptDocumentAttachmentBlob({
      ...decryptInput,
      binding: legacyBinding,
    }),
  ).rejects.toThrow("lacks blob KEK verification material");
});

test("decryptDocumentAttachmentBlob accepts a binding created after the blob write", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const bindingId = "550e8400-e29b-41d4-a716-446655440563";
  const slotId = "preview-rebound";
  const multipart = createMultipartBlobStageFixture();
  const rebound = await createBlobAttachmentServiceFixture({
    api: {
      ...multipart,
      bindBlobAttachment: async (_blobId, request) =>
        createBlobAttachmentBindResponse({
          blobId: fixture.blobId,
          documentManifest: fixture.writerProjection.documentManifest,
          request,
        }),
      getDocumentWriterProjection: async () => fixture.writerProjection,
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  }).uploadDocumentAttachment({
    author: fixture.author,
    bindingId,
    blobId: fixture.blobId,
    bytes: fixture.bytes,
    contentKey: fixture.contentKey,
    documentId: fixture.writerProjection.documentId,
    expectedBindingId: null,
    verifiedDocumentVersion: checkedDocumentVersion,
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    signedAt: "2026-04-27T00:01:00.000Z",
    slotId,
  });
  if (!rebound) {
    throw new Error("Expected rebound attachment fixture");
  }
  // The rebind keeps the blob's original write header and authorization.
  const original = createFixtureBinding(fixture);
  const binding = {
    ...stagedBindingSummary({
      request: {
        ...rebound.request,
        stagedBlob: { stageId: "rebind", writeHeader: original.writeHeader },
      },
      response: rebound.response,
    }),
    writeAuthorization: original.writeAuthorization,
  };

  const decrypted = await createBlobAttachmentServiceFixture({
    api: {},
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  }).decryptDocumentAttachmentBlob({
    binding,
    encryptedBytes: fixture.stagedBlob.encryptedBytes,
    expectedDocumentId: fixture.writerProjection.documentId,
    expectedSlotId: slotId,
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    writerProjection: fixture.writerProjection,
  });

  expect(Array.from(decrypted)).toEqual(Array.from(fixture.bytes));
});

test("decryptDocumentAttachmentBlob rejects bad writer projection signatures", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const tamperedProjection = structuredClone(fixture.writerProjection);
  const signedEvent = tamperedProjection.documentManifest.event
    .event as unknown as AccessEvent;
  const signature = signedEvent.signature;
  if (typeof signature !== "string" || signature.length === 0) {
    throw new Error("Expected signed document event fixture");
  }
  signedEvent.signature = `${signature.slice(0, -1)}${
    signature.endsWith("A") ? "B" : "A"
  }`;

  await expect(
    createBlobAttachmentServiceFixture({
      api: {},
      encapsulationSecretKey: fixture.secretKey,
      execSql: fixture.execSql,
    }).decryptDocumentAttachmentBlob({
      binding: createFixtureBinding(fixture),
      encryptedBytes: fixture.stagedBlob.encryptedBytes,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      writerProjection: tamperedProjection,
    }),
  ).rejects.toMatchObject({ code: "signature_mismatch" });
});

test("decryptDocumentAttachmentBlob rejects an unauthorized blob writer", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const binding = createFixtureBinding(fixture);
  const originalHeader = readWriteHeader(
    binding.writeHeader,
    "Uploaded blob write header",
  );
  const { signature: _signature, ...unsignedHeader } = originalHeader;
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const writerUserId = "unauthorized-blob-writer";
  const writerKeyFingerprint = await toFingerprint(signing.signingPublicKey);
  const writeHeader = await signWriteHeader(
    { ...unsignedHeader, writerKeyFingerprint, writerUserId },
    signing.signingPrivateKey,
  );

  const writerResolver = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: kem.publicKey,
    signingKeyFingerprint: writerKeyFingerprint,
    signingPublicKey: signing.signingPublicKey,
    userId: writerUserId,
  });

  await expect(
    createBlobAttachmentServiceFixture({
      api: {},
      encapsulationSecretKey: fixture.secretKey,
      execSql: fixture.execSql,
    }).decryptDocumentAttachmentBlob({
      binding: { ...binding, writeHeader: { ...writeHeader } },
      encryptedBytes: fixture.stagedBlob.encryptedBytes,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: Object.assign(
        async (userId: string) =>
          userId === writerUserId
            ? writerResolver(userId)
            : fixture.resolveProjectionUserKey(userId),
        {
          userDeviceChain: async (
            identity: Parameters<
              NonNullable<
                typeof fixture.resolveProjectionUserKey.userDeviceChain
              >
            >[0],
          ) =>
            identity.userId === writerUserId
              ? (writerResolver.userDeviceChain?.(identity) ?? null)
              : (fixture.resolveProjectionUserKey.userDeviceChain?.(identity) ??
                null),
        },
      ),
      writerProjection: fixture.writerProjection,
    }),
  ).rejects.toThrow("lacks write access through a committed blob target");
});

test("decryptDocumentAttachmentBlob rejects a server-forged ML-KEM blob wrap with authentic or re-encrypted ciphertext", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const binding = createFixtureBinding(fixture);
  const target = binding.contentKeyBundle.targets[0];
  const leafManifest =
    fixture.writerProjection.authorizingContainerPaths[0]?.path.at(-1);
  const containerKeyPublicKey = leafManifest
    ? Reflect.get(leafManifest.state, "containerKeyPublicKey")
    : undefined;
  if (!target || typeof containerKeyPublicKey !== "string") {
    throw new Error("Expected blob target and signed containerKeyPublicKey");
  }

  // Anyone holding the public manifest (including a dishonest server) can
  // encapsulate a syntactically valid ML-KEM wrap for a forged blob key.
  const forgedDek = crypto.getRandomValues(new Uint8Array(32));
  const forgedWrap = await wrapContentKeyToContainerPublicKey({
    binding: {
      containerId: target.containerId,
      containerKeyEpochId: target.containerKeyEpochId,
      contentKeyEpoch: binding.contentKeyBundle.contentKeyEpoch,
      kind: "Blob",
      objectId: binding.blobId,
    },
    containerKeyPublicKey,
    contentKey: forgedDek,
  });
  const forgedBinding = {
    ...binding,
    contentKeyBundle: {
      ...binding.contentKeyBundle,
      targets: [{ ...target, ...forgedWrap }],
    },
  };
  const blobs = createBlobAttachmentServiceFixture({
    api: {},
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  // 1. Forged wrap paired with authentic ciphertext fails AEAD chunk decryption
  //    (availability fault only; cannot forge plaintext).
  await expect(
    blobs.decryptDocumentAttachmentBlob({
      binding: forgedBinding,
      encryptedBytes: fixture.stagedBlob.encryptedBytes,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      writerProjection: fixture.writerProjection,
    }),
  ).rejects.toThrow();

  // 2. Forged wrap paired with server-re-encrypted same-length forged
  //    ciphertext (matching byteLength, contentRecordId, nonceDomainHash, and
  //    metadataHash!) fails strictly on the writer-signed ciphertextHash check
  //    before chunk decryption can return forged plaintext.
  const authenticHeader = readWriteHeader(
    binding.writeHeader,
    "Authentic blob write header",
  );
  const forgedPlaintext = Uint8Array.from(
    fixture.bytes,
    (byte) => byte ^ 0xff,
  ) as BlobBytes;
  const forgedEncrypted = await prepareBlobEncryption({
    blobId: binding.blobId,
    chunkSize: BLOB_CHUNK_SIZE_BYTES,
    contentKey: forgedDek,
    contentKeyBundle: {
      contentKeyEpoch: binding.contentKeyBundle.contentKeyEpoch,
      targetHash: binding.contentKeyBundle.targetHash,
      targets: forgedBinding.contentKeyBundle.targets,
    },
    organizationId: authenticHeader.organizationId,
    source: createBlobByteSource(forgedPlaintext),
  });
  const forgedCiphertext = new Uint8Array(forgedEncrypted.byteLength);
  let offset = 0;
  for (let i = 0; i < forgedEncrypted.partCount; i += 1) {
    const part = await forgedEncrypted.encryptPart(i);
    forgedCiphertext.set(part, offset);
    offset += part.byteLength;
  }

  await expect(
    blobs.decryptDocumentAttachmentBlob({
      binding: forgedBinding,
      encryptedBytes: forgedCiphertext,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      writerProjection: fixture.writerProjection,
    }),
  ).rejects.toMatchObject({
    code: "hash_mismatch",
    message: "Attachment blob write header does not match ciphertext",
    name: KeyingVerificationError.name,
  });
});
