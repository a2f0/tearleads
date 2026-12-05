import { expect, test } from "bun:test";
import {
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  type ContainerKeyEpoch,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  readKeyingCanonicalJson,
  signAccessEvent,
  toFingerprint,
  wrapContentKeyToContainerPublicKey,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import { createAuthor } from "../../../../test/helpers/data/documentFixturePrimitives";
import { createResponse } from "../../../../test/helpers/data/documentResponseFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import {
  collectBlobContainerKeks,
  verifiedBlobWrapTargetsFromDocumentProjection,
  wrapBlobContentKey,
} from "../../../data/blobs/attachments/projection";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { buildDocumentCreatePlan } from "../../../data/documents/shared/events";
import { deriveDocumentContentKeyCommitment } from "../../../data/documents/shared/sync/contentKeyCommitment";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";

/**
 * Builds a genuinely signed container + document writer projection whose
 * manifest commits to a `containerKeyPublicKey` that does NOT derive from the
 * wrapped container KEK secret. Every signature and manifest hash validates,
 * isolating the KEK-to-public-key binding check during blob upload.
 */
async function createMismatchedPublicKeyUploadFixture() {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const containerId = "mismatched-pk-container";
  const documentId = "550e8400-e29b-41d4-a716-446655440610";
  const signedAt = "2026-04-27T00:00:00.000Z";
  const userDeviceStateHash = "0".repeat(64);
  const realKek = crypto.getRandomValues(new Uint8Array(32));
  const forgedKek = crypto.getRandomValues(new Uint8Array(32));
  const forgedPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId,
    keyMaterial: forgedKek,
  });
  // Commit the epoch id to `forgedPublicKey` so manifest-level public checks
  // pass, while wrapping `realKek` (a different secret) to the member. Only
  // unwrapping the KEK and verifying its derived public key catches the split.
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId,
    keyEpoch: 1,
    keyMaterial: forgedKek,
  });
  const referencedUserDeviceHeads = [
    {
      keyFingerprint: await toFingerprint(keyPair.publicKey),
      userDeviceStateHash,
      userId: author.signerUserId,
      userKeyEpoch: 1,
    },
  ];
  const body: ContainerCreateAccessEventBody = {
    containerKeyEpochId,
    containerKeyPublicKey: forgedPublicKey,
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: author.signerUserId,
        subjectType: "user",
      },
    ],
    eventType: "container.create",
    metadataDocumentId: `${containerId}-metadata`,
    parentContainerId: null,
    parentManifestHash: null,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads,
    systemSlot: null,
  };
  const event = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash(
        readKeyingCanonicalJson(body, "Container create body"),
      ),
      dependencyManifestHashes: [],
      eventId: "event-mismatched-pk-container",
      eventType: "container.create",
      objectId: containerId,
      objectKind: "container",
      organizationId: author.organizationId,
      previousManifestHash: null,
      signedAt,
      signerDeviceId: author.signerDeviceId,
      signerKeyFingerprint: author.signerKeyFingerprint,
      signerUserId: author.signerUserId,
      version: 1,
    },
    author.signerPrivateKey,
  );
  const eventHash = await computeAccessEventHash(event);
  const state: ContainerAccessManifestState = {
    containerId,
    containerKeyEpochId,
    containerKeyPublicKey: forgedPublicKey,
    directGrants: body.directGrants,
    epoch: 1,
    eventHash,
    metadataDocumentId: body.metadataDocumentId,
    organizationId: author.organizationId,
    parentContainerId: null,
    parentManifestHash: null,
    previousManifestHash: null,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads,
    systemSlot: null,
    version: 1,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const keyEpoch: ContainerKeyEpoch = {
    accessManifestHash: manifestHash,
    containerId,
    createdByEventHash: eventHash,
    createdByManifestHash: manifestHash,
    id: containerKeyEpochId,
    keyEpoch: 1,
    parentContainerKeyEpochId: null,
  };
  const [recipient] = await wrapDekForRecipients(realKek, [keyPair.publicKey]);
  if (!recipient) throw new Error("Expected wrapped container KEK recipient");
  const recipientKeyEpochId = deriveUserRecipientKeyEpochId({
    userDeviceStateHash,
    userId: author.signerUserId,
    userKeyEpoch: 1,
  });
  const recipientTargets = [
    {
      recipientId: author.signerUserId,
      recipientKeyEpochId,
      recipientKeyFingerprint: recipient.keyFingerprint,
      recipientKind: "user" as const,
    },
  ];
  const wrap = {
    containerKeyEpochId,
    kemCipherText: bytesToBase64(recipient.kemCipherText),
    recipientId: author.signerUserId,
    recipientKeyEpochId,
    recipientKeyFingerprint: recipient.keyFingerprint,
    recipientKind: "user" as const,
    wrapManifestHash: manifestHash,
    wrappedKey: bytesToBase64(recipient.wrappedKey),
  };
  const containerProjection: ContainerWriterProjectionResponse = {
    containerId,
    containerKeks: [
      {
        accessManifestHash: manifestHash,
        containerId,
        containerKeyEpoch: 1,
        containerKeyEpochId,
        containerManifestHistory: [],
        keyEpoch: readCanonicalRecord(keyEpoch, "Container key epoch"),
        keyEpochHash: await computeContainerKeyEpochHash(keyEpoch),
        keyTargetHash:
          await computeContainerKekRecipientTargetHash(recipientTargets),
        keyring: null,
        parentContainerKeyEpochId: null,
        recipientTargets: recipientTargets.map((target) =>
          readCanonicalRecord(target, "Container recipient target"),
        ),
        wraps: [readCanonicalRecord(wrap, "Container wrap")],
      },
    ],
    organizationId: author.organizationId,
    path: [
      {
        event: {
          body: readCanonicalRecord(body, "Container event body"),
          event: readCanonicalRecord(event, "Container event"),
          eventHash,
        },
        manifest: readCanonicalRecord(manifest, "Container manifest"),
        manifestHash,
        state: readCanonicalRecord(state, "Container manifest state"),
      },
    ],
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [],
    },
  };
  const docContentKey = crypto.getRandomValues(new Uint8Array(32));
  const docWrap = await wrapContentKeyToContainerPublicKey({
    binding: {
      containerId,
      containerKeyEpochId,
      contentKeyEpoch: 1,
      kind: "Document",
      objectId: documentId,
    },
    containerKeyPublicKey: forgedPublicKey,
    contentKey: docContentKey,
  });
  const createPlan = await buildDocumentCreatePlan({
    author,
    containerProjection,
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey: docContentKey,
      contentKeyEpoch: 1,
      documentId,
    }),
    documentId,
    eventId: "event-mismatched-pk-document",
    signedAt,
    targetEnvelopes: [
      {
        containerId,
        containerKeyEpoch: 1,
        containerKeyEpochId,
        containerManifestHash: manifestHash,
        ...docWrap,
      },
    ],
  });
  const created = createResponse(createPlan);
  const writerProjection: DocumentWriterProjectionResponse = {
    authorizingContainerPaths: [containerProjection],
    contentKeyBundle: created.contentKeyBundle,
    documentContainerManifestHistory: [...containerProjection.path],
    documentId,
    documentKekTargets: created.documentKekTargets,
    documentManifest: created.accessManifest,
    documentManifestContainerPaths: [[...containerProjection.path]],
    documentManifestHistory: [],
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [],
    },
  };
  const resolveProjectionUserKey = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: keyPair.publicKey,
    signingKeyFingerprint: author.signerKeyFingerprint,
    signingPublicKey,
    userId: author.signerUserId,
  });

  return {
    author,
    documentId,
    resolveProjectionUserKey,
    secretKey: keyPair.secretKey,
    writerProjection,
  };
}

test("uploadDocumentAttachment fails closed before staging when containerKeyPublicKey does not match the KEK secret", async () => {
  const {
    author,
    documentId,
    resolveProjectionUserKey,
    secretKey,
    writerProjection,
  } = await createMismatchedPublicKeyUploadFixture();
  const { close, execSql } = await createTestExecSql(
    "blob-upload-public-key-mismatch",
  );
  const multipart = createMultipartBlobStageFixture();
  let stageCalled = false;
  let bindCalled = false;

  try {
    await expect(
      createBlobAttachmentServiceFixture({
        api: {
          ...multipart,
          bindBlobAttachment: async (blobId, request) => {
            bindCalled = true;
            return createBlobAttachmentBindResponse({
              blobId,
              documentManifest: writerProjection.documentManifest,
              request,
            });
          },
          getDocumentWriterProjection: async () => writerProjection,
          initiateMultipartBlobStage: async (request) => {
            stageCalled = true;
            return multipart.initiateMultipartBlobStage(request);
          },
        },
        encapsulationSecretKey: secretKey,
        execSql,
      }).uploadDocumentAttachment({
        author,
        bindingId: "550e8400-e29b-41d4-a716-446655440611",
        blobId: "550e8400-e29b-41d4-a716-446655440612",
        bytes: new Uint8Array([1, 2, 3, 4]) as BlobBytes,
        documentId,
        expectedBindingId: null,
        resolveProjectionUserKey,
        signedAt: "2026-04-27T00:00:00.000Z",
        slotId: "preview",
        verifiedDocumentVersion: checkedDocumentVersion,
      }),
    ).rejects.toThrow(
      /does not match (?:its )?(?:committed epoch|KEK material)/,
    );

    expect(stageCalled).toBe(false);
    expect(bindCalled).toBe(false);
  } finally {
    close();
  }
});

test("wrapBlobContentKey rejects a forged containerKeyPublicKey for a known container KEK", async () => {
  const { resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const { close, execSql } = await createTestExecSql(
    "wrap-blob-public-key-mismatch",
  );
  try {
    const knownContainerKeks = await collectBlobContainerKeks({
      execSql,
      resolveProjectionUserKey,
      secretKey,
      writerProjection,
    });
    const targets = verifiedBlobWrapTargetsFromDocumentProjection({
      bindingId: "550e8400-e29b-41d4-a716-446655440601",
      documentId: writerProjection.documentId,
      writerProjection,
    });
    const target = targets[0];
    if (!target) throw new Error("Expected at least one blob wrap target");
    expect(knownContainerKeks.has(target.containerKeyEpochId)).toBe(true);

    const forgedPublicKey = await deriveContainerKekWrappingPublicKey({
      containerId: target.containerId,
      keyMaterial: crypto.getRandomValues(new Uint8Array(32)),
    });
    const forgedProjection = structuredClone(writerProjection);
    const leaf = forgedProjection.authorizingContainerPaths[0]?.path.at(-1);
    if (!leaf) throw new Error("Expected authorizing leaf manifest");
    leaf.state = {
      ...leaf.state,
      containerKeyPublicKey: forgedPublicKey,
    };
    const contentKey = crypto.getRandomValues(new Uint8Array(32));

    await expect(
      wrapBlobContentKey({
        blobId: "550e8400-e29b-41d4-a716-446655440602",
        contentKey,
        contentKeyEpoch: 1,
        knownContainerKeks,
        targets,
        writerProjection: forgedProjection,
      }),
    ).rejects.toThrow(/wrapping public key does not match its KEK material/);

    const validEnvelopes = await wrapBlobContentKey({
      blobId: "550e8400-e29b-41d4-a716-446655440602",
      contentKey,
      contentKeyEpoch: 1,
      knownContainerKeks,
      targets,
      writerProjection,
    });
    expect(validEnvelopes).toHaveLength(1);
  } finally {
    close();
  }
});
