import { expect, test } from "bun:test";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  compareCanonicalStrings,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeContentRecordNonceDomainHash,
  computeDocumentContentKeyTargetHash,
  readKeyingCanonicalJson,
  signAccessEvent,
  signWriteHeader,
} from "@tearleads/crypto";
import { createContainerWriterProjectionFixture } from "@tearleads/test-utils";
import type {
  BlobAttachmentSummary,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  createFixtureBinding,
  createUploadedAttachmentFixture,
} from "../../../../test/helpers/workflows/blobHydration";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import { buildMaterializedDocumentLinkSetMutationPlan } from "../../documents/linkSet";
import { verifyRetainedAttachment } from "./retainedAttachmentVerification";

async function buildLinkedInaccessibleSiblingFixture() {
  const fixture = await createUploadedAttachmentFixture();
  const baseBinding = createFixtureBinding(fixture);
  const accessiblePath = fixture.writerProjection.authorizingContainerPaths[0];
  const accessibleLeaf = accessiblePath?.path.at(-1);
  const accessibleTarget = baseBinding.contentKeyBundle.targets[0];
  if (!accessiblePath || !accessibleLeaf || !accessibleTarget) {
    throw new Error("Expected accessible container path and target");
  }

  const sibling = await createContainerWriterProjectionFixture({
    containerId: crypto.randomUUID(),
    encapsulationPublicKey: fixture.publicKey,
    organizationId: fixture.author.organizationId,
    signerKeyFingerprint: fixture.author.signerKeyFingerprint,
    signerPrivateKey: fixture.author.signerPrivateKey,
    userId: fixture.author.signerUserId,
  });
  const linked = await buildMaterializedDocumentLinkSetMutationPlan({
    author: fixture.author,
    execSql: fixture.execSql,
    operation: "link",
    prepareBlobRewraps: async () => [],
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    targetContainerProjection: sibling,
    targetSecretKey: fixture.secretKey,
    writerProjection: fixture.writerProjection,
  });
  const linkedDocManifestHash = linked.plan.manifestHash;
  const siblingKek = sibling.containerKeks.at(-1);
  if (!siblingKek) throw new Error("Expected sibling KEK");

  const recitedSiblingHash = "e".repeat(64);
  const docTargetEntries = [
    {
      containerId: accessibleTarget.containerId,
      containerKeyEpoch: accessibleTarget.containerKeyEpoch,
      containerKeyEpochId: accessibleTarget.containerKeyEpochId,
      containerManifestHash: accessibleTarget.containerManifestHash,
    },
    {
      containerId: sibling.containerId,
      containerKeyEpoch: siblingKek.containerKeyEpoch,
      containerKeyEpochId: siblingKek.containerKeyEpochId,
      containerManifestHash: recitedSiblingHash,
    },
  ].sort((a, b) => compareCanonicalStrings(a.containerId, b.containerId));
  const linkedProjection: DocumentWriterProjectionResponse = {
    ...fixture.writerProjection,
    authorizingContainerPaths: [accessiblePath],
    contentKeyBundle: {
      ...linked.plan.request.contentKeyBundle,
      documentId: fixture.writerProjection.documentId,
      predecessorBridge: linked.plan.contentKeyArtifacts.predecessorBridge,
      sealedKeyring: linked.plan.contentKeyArtifacts.sealedKeyring,
      signedBundle: {
        ...linked.plan.contentKeyArtifacts.signedBundle,
        authorizingManifestHashes: [
          ...linked.plan.contentKeyArtifacts.signedBundle
            .authorizingManifestHashes,
        ],
        openingContainerManifestHashes: [
          ...linked.plan.contentKeyArtifacts.signedBundle
            .openingContainerManifestHashes,
        ],
      },
    },
    contentKeyBundleStale: true,
    documentContainerManifestHistory: [
      ...fixture.writerProjection.documentContainerManifestHistory,
      ...sibling.path,
    ],
    documentKekTargets: {
      documentId: fixture.writerProjection.documentId,
      documentKeyTargetHash:
        await computeDocumentContentKeyTargetHash(docTargetEntries),
      linkSetManifestHash: linkedDocManifestHash,
      linkedContainerKeyEpochIds: docTargetEntries.map(
        (t) => t.containerKeyEpochId,
      ),
      linkedContainerManifestHashes: docTargetEntries.map(
        (t) => t.containerManifestHash,
      ),
      targets: docTargetEntries,
    },
    documentManifest: {
      event: {
        body: linked.plan.body as unknown as Record<string, unknown>,
        event: linked.plan.event as unknown as Record<string, unknown>,
        eventHash: linked.plan.eventHash,
      },
      manifest: linked.plan.manifest as unknown as Record<string, unknown>,
      manifestHash: linked.plan.manifestHash,
      state: linked.plan.state as unknown as Record<string, unknown>,
    },
    documentManifestContainerPaths: [
      ...fixture.writerProjection.documentManifestContainerPaths,
      sibling.path,
    ],
    documentManifestHistory: [fixture.writerProjection.documentManifest],
  };

  const bindingId = crypto.randomUUID();
  const blobId = baseBinding.blobId;
  const bindBody = {
    bindingId,
    blobId,
    documentId: fixture.writerProjection.documentId,
    documentManifestHash: linkedDocManifestHash,
    eventType: "attachment.bind" as const,
    expectedBindingId: null,
    slotId: fixture.attachment.slotId,
  };
  const signedBindEvent = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash(
        readKeyingCanonicalJson(bindBody, "bind body"),
      ),
      dependencyManifestHashes: [
        linkedDocManifestHash,
        accessibleLeaf.manifestHash,
      ],
      eventId: crypto.randomUUID(),
      eventType: "attachment.bind",
      objectId: blobId,
      objectKind: "blob",
      organizationId: fixture.author.organizationId,
      previousManifestHash: null,
      signedAt: "2026-08-22T12:00:00.000Z",
      signerDeviceId: fixture.author.signerDeviceId,
      signerKeyFingerprint: fixture.author.signerKeyFingerprint,
      signerUserId: fixture.author.signerUserId,
      version: 1,
    },
    fixture.author.signerPrivateKey,
  );
  const signedBindEventHash = await computeAccessEventHash(signedBindEvent);
  const blobTargets = [
    {
      bindingId,
      containerId: accessibleTarget.containerId,
      containerKeyEpoch: accessibleTarget.containerKeyEpoch,
      containerKeyEpochId: accessibleTarget.containerKeyEpochId,
      containerManifestHash: accessibleTarget.containerManifestHash,
      documentId: fixture.writerProjection.documentId,
    },
    {
      bindingId,
      containerId: sibling.containerId,
      containerKeyEpoch: siblingKek.containerKeyEpoch,
      containerKeyEpochId: siblingKek.containerKeyEpochId,
      containerManifestHash: recitedSiblingHash,
      documentId: fixture.writerProjection.documentId,
    },
  ].sort((a, b) =>
    compareCanonicalStrings(
      `${a.bindingId}:${a.documentId}:${a.containerId}:${a.containerKeyEpochId}`,
      `${b.bindingId}:${b.documentId}:${b.containerId}:${b.containerKeyEpochId}`,
    ),
  );
  const blobKeyTargetHash = await computeBlobContentKeyTargetHash(blobTargets);
  const linkedContainerManifestHashes = [
    ...new Set(blobTargets.map((t) => t.containerManifestHash)),
  ].sort(compareCanonicalStrings);
  const linkedContainerKeyEpochIds = [
    ...new Set(blobTargets.map((t) => t.containerKeyEpochId)),
  ].sort(compareCanonicalStrings);
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    activeBindingIds: [bindingId],
    blobId,
    blobKeyTargetHash,
    documentManifestHashes: [linkedDocManifestHash],
    linkedContainerKeyEpochIds,
    linkedContainerManifestHashes,
    organizationId: fixture.author.organizationId,
    version: 1,
  });
  const writeHeader = await signWriteHeader(
    {
      accessManifestHash: blobAccessManifestHash,
      ciphertextHash: "1".repeat(64),
      contentKeyEpoch: 1,
      contentRecordId: blobId,
      dependencyManifestHashes: [accessibleLeaf.manifestHash],
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      metadataHash: "2".repeat(64),
      nonceDomainHash: await computeContentRecordNonceDomainHash({
        contentKeyEpoch: 1,
        contentRecordId: blobId,
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        objectId: blobId,
        objectKind: "blob",
        organizationId: fixture.author.organizationId,
        version: 1,
      }),
      objectId: blobId,
      objectKind: "blob",
      organizationId: fixture.author.organizationId,
      signedAt: "2026-08-22T12:00:00.000Z",
      targetHash: blobKeyTargetHash,
      version: 1,
      writerDeviceId: fixture.author.signerDeviceId,
      writerKeyFingerprint: fixture.author.signerKeyFingerprint,
      writerUserId: fixture.author.signerUserId,
    },
    fixture.author.signerPrivateKey,
  );
  const blobKekTargets = {
    activeBindingIds: [bindingId],
    blobAccessManifestHash,
    blobId,
    blobKeyTargetHash,
    documentManifestHashes: [linkedDocManifestHash],
    linkedContainerKeyEpochIds,
    linkedContainerManifestHashes,
    organizationId: fixture.author.organizationId,
    targets: blobTargets,
  };
  const multiBinding: BlobAttachmentSummary = {
    ...baseBinding,
    bindingEvent: {
      body: bindBody,
      event: { ...signedBindEvent },
      eventHash: signedBindEventHash,
    },
    bindingId,
    blobKekTargets,
    contentKeyBundle: {
      blobId,
      contentKeyEpoch: 1,
      targetHash: blobKeyTargetHash,
      targets: blobTargets.map((target) => ({
        ...target,
        wrappedKey: accessibleTarget.wrappedKey,
        wrappingMetadata: accessibleTarget.wrappingMetadata,
      })),
    },
    documentManifestHash: linkedDocManifestHash,
    previousBindingId: null,
    writeAuthorization: blobKekTargets,
    writeHeader: { ...writeHeader },
  };

  return { baseBinding, fixture, linkedProjection, multiBinding };
}

const missingWriteHeader = undefined as unknown as Record<string, unknown>;

test("verifyRetainedAttachment skips writeHeader when all targets are directly verified", async () => {
  const fixture = await createUploadedAttachmentFixture();
  await expect(
    verifyRetainedAttachment({
      binding: {
        ...createFixtureBinding(fixture),
        writeHeader: missingWriteHeader,
      },
      execSql: fixture.execSql,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      writerProjection: fixture.writerProjection,
    }),
  ).resolves.toBeUndefined();
});

test("verifyRetainedAttachment lazily anchors an inaccessible sibling wrap via signed writeHeader and fails closed without it", async () => {
  const { fixture, linkedProjection, multiBinding } =
    await buildLinkedInaccessibleSiblingFixture();

  // Accepted when signed writeHeader commits to the recited sibling target.
  await verifyRetainedAttachment({
    binding: multiBinding,
    execSql: fixture.execSql,
    expectedDocumentId: fixture.writerProjection.documentId,
    expectedSlotId: fixture.attachment.slotId,
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    writerProjection: linkedProjection,
  });

  // Fails closed when writeHeader is missing for an inaccessible sibling wrap.
  await expect(
    verifyRetainedAttachment({
      binding: { ...multiBinding, writeHeader: missingWriteHeader },
      execSql: fixture.execSql,
      expectedDocumentId: fixture.writerProjection.documentId,
      expectedSlotId: fixture.attachment.slotId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      writerProjection: linkedProjection,
    }),
  ).rejects.toThrow(ProjectionDependencyUnavailableError);
});
