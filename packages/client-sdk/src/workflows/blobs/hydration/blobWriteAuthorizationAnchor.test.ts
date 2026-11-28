import { afterEach, expect, test } from "bun:test";
import {
  BLOB_CONTENT_KEY_WRAP_SUITE,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeContentRecordNonceDomainHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  makeVerifiedBlobKekTargets,
  signWriteHeader,
  toFingerprint,
  wrapContentKey,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createContainerWriterProjectionFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { createScenario } from "../../../../test/helpers/data/ancestorCitationScenario";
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
import { resolveAnchoredBlobWriteContainerPaths } from "./blobWriteAuthorizationAnchor";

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
        recipientEncapsulationPublicKey: recipient.kem.publicKey,
        subjectId: recipient.userId,
        subjectType: "user",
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
    const linkedContainerKeyEpochIds = input.targets.map(
      (target) => target.containerKeyEpochId,
    );
    const linkedContainerManifestHashes = input.targets.map(
      (target) => target.containerManifestHash,
    );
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
});

test("resolveAnchoredBlobWriteContainerPaths rejects a blob header regressing an ancestor head below document floors", async () => {
  const { alice, child1, root1, root2 } = await createScenario();
  const organizationId = root1.state.organizationId;
  const documentId = "blob-floor-document";
  const d1Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root2.manifestHash, child1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const d1 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: d1Event,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
    previousManifestHash: null,
  });

  const childKeyEpochId = child1.state.containerKeyEpochId;
  if (!childKeyEpochId) throw new Error("Expected child containerKeyEpochId");
  expect(() =>
    resolveAnchoredBlobWriteContainerPaths({
      authorization: {
        containerPathByManifestHash: new Map([
          [root1.manifestHash, [root1]],
          [root2.manifestHash, [root2]],
          [child1.manifestHash, [root2, child1]],
        ]),
        documentManifestByHash: new Map([[d1.manifestHash, d1]]),
        principalPolicies: [],
      },
      blobKekTargets: makeVerifiedBlobKekTargets({
        activeBindingIds: ["binding-1"],
        blobAccessManifestHash: "a".repeat(64),
        blobId: "blob-1",
        blobKeyTargetHash: "b".repeat(64),
        documentManifestHashes: [d1.manifestHash],
        linkedContainerKeyEpochIds: [childKeyEpochId],
        linkedContainerManifestHashes: [child1.manifestHash],
        organizationId,
        targets: [
          {
            bindingId: "binding-1",
            containerId: child1.state.containerId,
            containerKeyEpoch: child1.state.epoch,
            containerKeyEpochId: childKeyEpochId,
            containerManifestHash: child1.manifestHash,
            documentId,
          },
        ],
      }),
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      documentId,
      organizationId,
    }),
  ).toThrow("does not descend");
});
