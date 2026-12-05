import { afterEach, expect, test } from "bun:test";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeContentRecordNonceDomainHash,
  deriveContainerKekWrappingPublicKey,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signWriteHeader,
  toFingerprint,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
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
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { stagedBindingSummary } from "../../../../test/helpers/workflows/blobHydrationFixture";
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
    resolver: createTestTrustedUserIdentityResolver({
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
  const resolvers = new Map([
    [alice.userId, alice.resolver],
    [bob.userId, bob.resolver],
    [mallory.userId, mallory.resolver],
  ]);
  const resolveProjectionUserKey = Object.assign(
    async (userId: string) => resolvers.get(userId)?.(userId) ?? null,
    {
      userDeviceChain: async (identity: { readonly userId: string }) => {
        const resolver = resolvers.get(identity.userId);
        return resolver?.userDeviceChain
          ? resolver.userDeviceChain(
              identity as Parameters<typeof resolver.userDeviceChain>[0],
            )
          : null;
      },
    },
  );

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
  async function shareRead(
    previousProjection: typeof containerA0,
    eventId: string,
    recipient: Awaited<ReturnType<typeof makeUser>>,
    signedAt: string,
  ) {
    const { plan } = await buildMaterializedContainerSharePlan({
      accessLevel: "read",
      author: aliceAuthor,
      eventId,
      execSql: aliceDb.execSql,
      previousProjection,
      recipient: {
        subjectId: recipient.userId,
        subjectType: "user",
        userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
          publicKey: recipient.kem.publicKey,
          userId: recipient.userId,
        }),
      },
      resolveProjectionUserKey,
      signedAt,
      targetSecretKey: alice.kem.secretKey,
    });
    return containerWriterProjectionFromSharePlan({ plan, previousProjection });
  }
  const containerA1 = await shareRead(
    containerA0,
    "share-bob-read",
    bob,
    "2026-04-27T00:00:01.000Z",
  );
  const containerA = await shareRead(
    containerA1,
    "share-mallory-read",
    mallory,
    "2026-04-27T00:00:02.000Z",
  );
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
  const authenticBinding = stagedBindingSummary(uploaded);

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
  const wrappedA = await wrapContentKeyToContainerPublicKey({
    binding: {
      containerId: targetA.containerId,
      containerKeyEpochId: targetA.containerKeyEpochId,
      contentKeyEpoch: 1,
      kind: "Blob",
      objectId: blobId,
    },
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: targetA.containerId,
      keyMaterial: kekMaterialA,
    }),
    contentKey: evilKey,
  });
  const forgedBundle = {
    blobId,
    contentKeyEpoch: 1,
    targetHash: await computeBlobContentKeyTargetHash([targetA]),
    targets: [
      {
        ...targetA,
        ...wrappedA,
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
  const authenticEncryptedBytes = multipartApi.getAssembledBytes();
  if (!authenticEncryptedBytes) {
    throw new Error("Expected authentic multipart upload bytes");
  }

  // Case 0: honest attachment decrypt with anchored write authorization succeeds.
  const honestDecrypted = await bobBlobs.decryptDocumentAttachmentBlob({
    binding: authenticBinding,
    encryptedBytes: authenticEncryptedBytes,
    expectedDocumentId: documentId,
    expectedSlotId: slotId,
    resolveProjectionUserKey,
    writerProjection: honestWriterProjection,
  });
  expect(new TextDecoder().decode(honestDecrypted)).toBe("authentic-bytes");

  async function decryptForgedCase(input: {
    readonly activeBindingIds: readonly string[];
    readonly dependencyManifestHashes: readonly string[];
    readonly documentManifestHashes: readonly string[];
    readonly targets: readonly (typeof targetA)[];
  }) {
    const targetHash = await computeBlobContentKeyTargetHash(input.targets);
    const linkedContainerKeyEpochIds = [
      ...new Set(input.targets.map((target) => target.containerKeyEpochId)),
    ].sort();
    const linkedContainerManifestHashes = [
      ...new Set(input.targets.map((target) => target.containerManifestHash)),
    ].sort();
    const blobAccessManifestHash = await computeBlobAccessManifestHash({
      activeBindingIds: [...input.activeBindingIds],
      blobId,
      blobKeyTargetHash: targetHash,
      documentManifestHashes: [...input.documentManifestHashes],
      linkedContainerKeyEpochIds,
      linkedContainerManifestHashes,
      organizationId,
      version: 1,
    });
    const header = await signWriteHeader(
      {
        accessManifestHash: blobAccessManifestHash,
        ciphertextHash: plan.sha256,
        contentKeyEpoch: 1,
        contentRecordId: blobId,
        dependencyManifestHashes: [...input.dependencyManifestHashes],
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        metadataHash: plan.metadataHash,
        nonceDomainHash,
        objectId: blobId,
        objectKind: "blob",
        organizationId,
        signedAt: "2026-04-27T00:00:05.000Z",
        targetHash,
        version: 1,
        writerDeviceId: "mallory-device",
        writerKeyFingerprint: mallory.signingKeyFingerprint,
        writerUserId: mallory.userId,
      },
      mallory.signing.signingPrivateKey,
    );
    return bobBlobs.decryptDocumentAttachmentBlob({
      binding: {
        ...authenticBinding,
        contentKeyBundle: forgedBundle,
        writeAuthorization: {
          activeBindingIds: [...input.activeBindingIds],
          blobAccessManifestHash,
          blobId,
          blobKeyTargetHash: targetHash,
          documentManifestHashes: [...input.documentManifestHashes],
          linkedContainerKeyEpochIds,
          linkedContainerManifestHashes,
          organizationId,
          targets: [...input.targets],
        },
        writeHeader: { ...header },
      },
      encryptedBytes: forgedEncryptedBytes,
      expectedDocumentId: documentId,
      expectedSlotId: slotId,
      resolveProjectionUserKey,
      writerProjection: tamperedProjection,
    });
  }

  // Case 1: unanchored documentManifestHashes citing Container M.
  await expect(
    decryptForgedCase({
      activeBindingIds: [forgedTargetM.bindingId],
      dependencyManifestHashes: [leafM.manifestHash],
      documentManifestHashes: ["0".repeat(64)],
      targets: [forgedTargetM],
    }),
  ).rejects.toMatchObject({
    code: "object_mismatch",
    message: expect.stringContaining(
      "not anchored to a verified document manifest",
    ),
  });

  // Case 2: real documentManifestHashes + write header citing only Container M.
  const mixedTargets = [targetA, forgedTargetM];
  const docHash = honestWriterProjection.documentManifest.manifestHash;
  await expect(
    decryptForgedCase({
      activeBindingIds: [bindingId, forgedTargetM.bindingId],
      dependencyManifestHashes: [leafM.manifestHash],
      documentManifestHashes: [docHash],
      targets: mixedTargets,
    }),
  ).rejects.toMatchObject({
    code: "object_mismatch",
    message: expect.stringContaining(
      "does not cite a target linked to this document",
    ),
  });

  // Case 3: smuggling unrelated Container M alongside anchored Container A.
  await expect(
    decryptForgedCase({
      activeBindingIds: [bindingId, forgedTargetM.bindingId],
      dependencyManifestHashes: [leafA.manifestHash, leafM.manifestHash].sort(),
      documentManifestHashes: [docHash],
      targets: mixedTargets,
    }),
  ).rejects.toMatchObject({
    code: "object_mismatch",
    message: expect.stringContaining(
      "cites a container not linked to this document",
    ),
  });

  // Case 4: mislabeling Container M's manifest hash under anchored Container A's id
  // alongside a matching target for Container M must not pass anchoring.
  const mislabeledTargetA = {
    ...targetA,
    containerManifestHash: leafM.manifestHash,
  };
  await expect(
    decryptForgedCase({
      activeBindingIds: [bindingId, forgedTargetM.bindingId],
      dependencyManifestHashes: [leafM.manifestHash],
      documentManifestHashes: [docHash],
      targets: [mislabeledTargetA, forgedTargetM],
    }),
  ).rejects.toMatchObject({
    code: "object_mismatch",
    message: expect.stringContaining(
      "does not cite a target linked to this document",
    ),
  });

  // Case 5: smuggling Container M via mislabeled target alongside real Container A.
  const smuggledBindingId = "550e8400-e29b-41d4-a716-4466554409fd";
  const smuggledTargetA = {
    ...mislabeledTargetA,
    bindingId: smuggledBindingId,
  };
  await expect(
    decryptForgedCase({
      activeBindingIds: [bindingId, smuggledBindingId, forgedTargetM.bindingId],
      dependencyManifestHashes: [leafA.manifestHash, leafM.manifestHash].sort(),
      documentManifestHashes: [docHash],
      targets: [targetA, smuggledTargetA, forgedTargetM],
    }),
  ).rejects.toMatchObject({
    code: "object_mismatch",
    message: expect.stringContaining(
      "cites a container not linked to this document",
    ),
  });
});
