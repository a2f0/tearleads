import { afterEach, expect, test } from "bun:test";
import {
  BLOB_CONTENT_KEY_WRAP_SUITE,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeContentRecordNonceDomainHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signWriteHeader,
  toFingerprint,
  wrapContentKey,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createContainerWriterProjectionFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import { createResponse } from "../../../../test/helpers/data/documentResponseFixtures";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { createFixtureBinding } from "../../../../test/helpers/workflows/blobHydrationFixture";
import { prepareBlobEncryption } from "../../../data/blobs/attachments/crypto";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { unwrapContainerKekPath } from "../../../data/documents/shared/containerKek";
import { containerWriterProjectionFromSharePlan } from "../../containers/child/rekey/rekeyProjection";
import { buildMaterializedContainerSharePlan } from "../../containers/child/share/shareMaterialization";
import { buildMaterializedDocumentCreatePlan } from "../../documents/create";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function makeUser(userId: string) {
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const signingKeyFingerprint = await toFingerprint(signing.signingPublicKey);
  return {
    identity: createTestTrustedUserIdentity({
      encapsulationPublicKey: kem.publicKey,
      signingKeyFingerprint,
      signingPublicKey: signing.signingPublicKey,
      userId,
    }),
    kem,
    signing,
    signingKeyFingerprint,
    userId,
  };
}

test("rejects blob write authorization citing an unrelated same-org container", async () => {
  const organizationId = "550e8400-e29b-41d4-a716-446655440900";
  const containerAId = "550e8400-e29b-41d4-a716-446655440901";
  const containerMId = "550e8400-e29b-41d4-a716-446655440902";
  const documentId = "550e8400-e29b-41d4-a716-446655440910";
  const blobId = "550e8400-e29b-41d4-a716-446655440920";
  const bindingId = "550e8400-e29b-41d4-a716-446655440921";
  const slotId = "preview";

  const alice = await makeUser("550e8400-e29b-41d4-a716-4466554409a1");
  const bob = await makeUser("550e8400-e29b-41d4-a716-4466554409b2");
  const mallory = await makeUser("550e8400-e29b-41d4-a716-4466554409c3");
  const identities = new Map([
    [alice.userId, alice.identity],
    [bob.userId, bob.identity],
    [mallory.userId, mallory.identity],
  ]);
  const resolveProjectionUserKey = async (userId: string) =>
    identities.get(userId) ?? null;

  const aliceDb = await createTestExecSql("blob-anchor-alice");
  const bobDb = await createTestExecSql("blob-anchor-bob");
  const malloryDb = await createTestExecSql("blob-anchor-mallory");
  closers.push(aliceDb.close, bobDb.close, malloryDb.close);

  const aliceAuthor = {
    organizationId,
    signerDeviceId: "alice-device",
    signerKeyFingerprint: alice.signingKeyFingerprint,
    signerPrivateKey: alice.signing.signingPrivateKey,
    signerUserId: alice.userId,
  };
  const containerA0 = await createContainerWriterProjectionFixture({
    containerId: containerAId,
    encapsulationPublicKey: alice.kem.publicKey,
    organizationId,
    signerKeyFingerprint: alice.signingKeyFingerprint,
    signerPrivateKey: alice.signing.signingPrivateKey,
    userId: alice.userId,
  });
  const shareBob = await buildMaterializedContainerSharePlan({
    accessLevel: "read",
    author: aliceAuthor,
    eventId: "share-bob-read",
    execSql: aliceDb.execSql,
    previousProjection: containerA0,
    recipient: {
      recipientEncapsulationPublicKey: bob.kem.publicKey,
      subjectId: bob.userId,
      subjectType: "user",
    },
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:01.000Z",
    targetSecretKey: alice.kem.secretKey,
  });
  const containerA1 = await containerWriterProjectionFromSharePlan({
    plan: shareBob.plan,
    previousProjection: containerA0,
  });
  const shareMallory = await buildMaterializedContainerSharePlan({
    accessLevel: "read",
    author: aliceAuthor,
    eventId: "share-mallory-read",
    execSql: aliceDb.execSql,
    previousProjection: containerA1,
    recipient: {
      recipientEncapsulationPublicKey: mallory.kem.publicKey,
      subjectId: mallory.userId,
      subjectType: "user",
    },
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:02.000Z",
    targetSecretKey: alice.kem.secretKey,
  });
  const containerA = await containerWriterProjectionFromSharePlan({
    plan: shareMallory.plan,
    previousProjection: containerA1,
  });
  const containerM = await createContainerWriterProjectionFixture({
    containerId: containerMId,
    encapsulationPublicKey: mallory.kem.publicKey,
    organizationId,
    signerKeyFingerprint: mallory.signingKeyFingerprint,
    signerPrivateKey: mallory.signing.signingPrivateKey,
    userId: mallory.userId,
  });

  const createdDoc = await buildMaterializedDocumentCreatePlan({
    author: aliceAuthor,
    containerProjection: containerA,
    contentKey: crypto.getRandomValues(new Uint8Array(32)),
    documentId,
    eventId: "create-doc",
    signedAt: "2026-04-27T00:00:03.000Z",
    targetSecretKey: alice.kem.secretKey,
    trustedLocalProjection: true,
  });
  const docCreateResponse = createResponse(createdDoc.plan);
  const honestWriterProjection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    documentId: docCreateResponse.id,
    documentManifest: docCreateResponse.accessManifest,
    documentManifestHistory: [],
    documentManifestContainerPaths: [[...containerA.path]],
    documentContainerManifestHistory: [
      ...containerA.path,
      ...containerA.containerKeks.flatMap((k) => k.containerManifestHistory),
    ],
    documentKekTargets: docCreateResponse.documentKekTargets,
    contentKeyBundle: docCreateResponse.contentKeyBundle,
    authorizingContainerPaths: [containerA],
  };

  const multipartApi = createMultipartBlobStageFixture();
  const uploaded = await createBlobAttachmentServiceFixture({
    api: {
      ...multipartApi,
      bindBlobAttachment: async (_blobId, request) =>
        createBlobAttachmentBindResponse({
          blobId,
          documentManifest: honestWriterProjection.documentManifest,
          request,
        }),
      getDocumentWriterProjection: async () => honestWriterProjection,
    },
    encapsulationSecretKey: alice.kem.secretKey,
    execSql: aliceDb.execSql,
  }).uploadDocumentAttachment({
    author: aliceAuthor,
    bindingId,
    blobId,
    bytes: new TextEncoder().encode("authentic-bytes") as BlobBytes,
    contentKey: crypto.getRandomValues(new Uint8Array(32)),
    documentId,
    expectedBindingId: null,
    verifiedDocumentVersion: checkedDocumentVersion,
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:04.000Z",
    slotId,
  });
  if (!uploaded) throw new Error("Expected uploaded attachment");
  const authenticBinding = createFixtureBinding({ uploaded } as never);

  const malloryKeksA = await unwrapContainerKekPath({
    execSql: malloryDb.execSql,
    projection: containerA,
    resolveProjectionUserKey,
    secretKey: mallory.kem.secretKey,
  });
  const leafA = containerA.path.at(-1);
  const kekA = containerA.containerKeks.at(-1);
  const leafM = containerM.path.at(-1);
  const kekM = containerM.containerKeks.at(-1);
  if (!leafA || !kekA || !leafM || !kekM) {
    throw new Error("Expected container fixtures");
  }
  const kekMaterialA = malloryKeksA.get(kekA.containerKeyEpochId);
  if (!kekMaterialA) throw new Error("Expected Mallory KEK_A");

  const forgedPlaintext = new TextEncoder().encode("forged") as BlobBytes;
  const evilKey = crypto.getRandomValues(new Uint8Array(32));
  const targetA = {
    bindingId,
    containerId: containerAId,
    containerKeyEpoch: kekA.containerKeyEpoch,
    containerKeyEpochId: kekA.containerKeyEpochId,
    containerManifestHash: leafA.manifestHash,
    documentId,
  };
  const wrappedA = await wrapContentKey(evilKey, kekMaterialA, {
    containerId: targetA.containerId,
    containerKeyEpochId: targetA.containerKeyEpochId,
    contentKeyEpoch: 1,
    kind: "Blob",
    objectId: blobId,
  });
  const forgedBundle = {
    blobId,
    contentKeyEpoch: 1,
    targetHash: await computeBlobContentKeyTargetHash([targetA]),
    targets: [
      {
        ...targetA,
        wrappedKey: bytesToBase64(wrappedA.ciphertext),
        wrappingMetadata: {
          iv: bytesToBase64(wrappedA.iv),
          suite: BLOB_CONTENT_KEY_WRAP_SUITE,
        },
      },
    ],
  };
  const plan = await prepareBlobEncryption({
    blobId,
    contentKey: evilKey,
    contentKeyBundle: forgedBundle,
    organizationId,
    source: {
      byteLength: forgedPlaintext.byteLength,
      read: async (offset, length) =>
        forgedPlaintext.slice(offset, offset + length),
    },
  });
  const forgedEncryptedBytes = await plan.encryptPart(0);
  const forgedTargetM = {
    bindingId: "550e8400-e29b-41d4-a716-4466554409ff",
    containerId: containerMId,
    containerKeyEpoch: kekM.containerKeyEpoch,
    containerKeyEpochId: kekM.containerKeyEpochId,
    containerManifestHash: leafM.manifestHash,
    documentId: "550e8400-e29b-41d4-a716-4466554409fe",
  };
  const nonceDomainHash = await computeContentRecordNonceDomainHash({
    contentKeyEpoch: 1,
    contentRecordId: blobId,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    objectId: blobId,
    objectKind: "blob",
    organizationId,
    version: 1,
  });
  const tamperedProjection: DocumentWriterProjectionResponse = {
    ...honestWriterProjection,
    documentManifestContainerPaths: [
      ...honestWriterProjection.documentManifestContainerPaths,
      [...containerM.path],
    ],
  };
  const bobBlobs = createBlobAttachmentServiceFixture({
    api: {},
    encapsulationSecretKey: bob.kem.secretKey,
    execSql: bobDb.execSql,
  });

  // Case 1: unanchored documentManifestHashes citing Container M.
  const writeTargetHash1 = await computeBlobContentKeyTargetHash([
    forgedTargetM,
  ]);
  const writeManifestHash1 = await computeBlobAccessManifestHash({
    activeBindingIds: [forgedTargetM.bindingId],
    blobId,
    blobKeyTargetHash: writeTargetHash1,
    documentManifestHashes: ["0".repeat(64)],
    linkedContainerKeyEpochIds: [forgedTargetM.containerKeyEpochId],
    linkedContainerManifestHashes: [forgedTargetM.containerManifestHash],
    organizationId,
    version: 1,
  });
  const forgedHeader1 = await signWriteHeader(
    {
      accessManifestHash: writeManifestHash1,
      ciphertextHash: plan.sha256,
      contentKeyEpoch: 1,
      contentRecordId: blobId,
      dependencyManifestHashes: [leafM.manifestHash],
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      metadataHash: plan.metadataHash,
      nonceDomainHash,
      objectId: blobId,
      objectKind: "blob",
      organizationId,
      signedAt: "2026-04-27T00:00:05.000Z",
      targetHash: writeTargetHash1,
      version: 1,
      writerDeviceId: "mallory-device",
      writerKeyFingerprint: mallory.signingKeyFingerprint,
      writerUserId: mallory.userId,
    },
    mallory.signing.signingPrivateKey,
  );
  await expect(
    bobBlobs.decryptDocumentAttachmentBlob({
      binding: {
        ...authenticBinding,
        contentKeyBundle: forgedBundle,
        writeAuthorization: {
          activeBindingIds: [forgedTargetM.bindingId],
          blobAccessManifestHash: writeManifestHash1,
          blobId,
          blobKeyTargetHash: writeTargetHash1,
          documentManifestHashes: ["0".repeat(64)],
          linkedContainerKeyEpochIds: [forgedTargetM.containerKeyEpochId],
          linkedContainerManifestHashes: [forgedTargetM.containerManifestHash],
          organizationId,
          targets: [forgedTargetM],
        },
        writeHeader: { ...forgedHeader1 },
      },
      encryptedBytes: forgedEncryptedBytes,
      expectedDocumentId: documentId,
      expectedSlotId: slotId,
      resolveProjectionUserKey,
      writerProjection: tamperedProjection,
    }),
  ).rejects.toMatchObject({ code: "object_mismatch" });

  // Case 2: real documentManifestHashes + smuggled Container M target alongside A.
  const mixedTargets = [targetA, forgedTargetM];
  const writeTargetHash2 = await computeBlobContentKeyTargetHash(mixedTargets);
  const writeManifestHash2 = await computeBlobAccessManifestHash({
    activeBindingIds: [bindingId, forgedTargetM.bindingId],
    blobId,
    blobKeyTargetHash: writeTargetHash2,
    documentManifestHashes: [
      honestWriterProjection.documentManifest.manifestHash,
    ],
    linkedContainerKeyEpochIds: [
      targetA.containerKeyEpochId,
      forgedTargetM.containerKeyEpochId,
    ],
    linkedContainerManifestHashes: [
      targetA.containerManifestHash,
      forgedTargetM.containerManifestHash,
    ],
    organizationId,
    version: 1,
  });
  const forgedHeader2 = await signWriteHeader(
    {
      accessManifestHash: writeManifestHash2,
      ciphertextHash: plan.sha256,
      contentKeyEpoch: 1,
      contentRecordId: blobId,
      dependencyManifestHashes: [leafM.manifestHash],
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      metadataHash: plan.metadataHash,
      nonceDomainHash,
      objectId: blobId,
      objectKind: "blob",
      organizationId,
      signedAt: "2026-04-27T00:00:05.000Z",
      targetHash: writeTargetHash2,
      version: 1,
      writerDeviceId: "mallory-device",
      writerKeyFingerprint: mallory.signingKeyFingerprint,
      writerUserId: mallory.userId,
    },
    mallory.signing.signingPrivateKey,
  );
  await expect(
    bobBlobs.decryptDocumentAttachmentBlob({
      binding: {
        ...authenticBinding,
        contentKeyBundle: forgedBundle,
        writeAuthorization: {
          activeBindingIds: [bindingId, forgedTargetM.bindingId],
          blobAccessManifestHash: writeManifestHash2,
          blobId,
          blobKeyTargetHash: writeTargetHash2,
          documentManifestHashes: [
            honestWriterProjection.documentManifest.manifestHash,
          ],
          linkedContainerKeyEpochIds: [
            targetA.containerKeyEpochId,
            forgedTargetM.containerKeyEpochId,
          ],
          linkedContainerManifestHashes: [
            targetA.containerManifestHash,
            forgedTargetM.containerManifestHash,
          ],
          organizationId,
          targets: mixedTargets,
        },
        writeHeader: { ...forgedHeader2 },
      },
      encryptedBytes: forgedEncryptedBytes,
      expectedDocumentId: documentId,
      expectedSlotId: slotId,
      resolveProjectionUserKey,
      writerProjection: tamperedProjection,
    }),
  ).rejects.toMatchObject({ code: "object_mismatch" });
});
