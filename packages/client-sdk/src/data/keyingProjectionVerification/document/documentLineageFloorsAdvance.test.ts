import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  verifyWriteHeader,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createWriteHeaderFixture } from "@tearleads/crypto/write-header-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createScenario,
  manifestBundle,
} from "../../../../test/helpers/data/ancestorCitationScenario";
import { signEpoch1BundleWithSigner } from "../../../../test/helpers/data/signedContentKeyBundleFixture";
import { documentWriteAuthorizationForHeader } from "../../documents/shared/sync/syncResponseAuthorization";
import { openPrincipalPolicyBundleReader } from "../../persistence/principalPolicy/principalPolicyBundleRepository";
import { verifyDocumentWriterProjectionAuthorization } from "./documentProjectionVerification";

test("accepts advancing container heads across document history and content WriteHeaders", async () => {
  const { alice, child1, resolveUserKey, root1, root2 } =
    await createScenario();
  const organizationId = root1.state.organizationId;
  const documentId = "doc-lineage-advance-positive";
  const child2 = await createContainerManifestFixture({
    containerId: "doc-lineage-advance-child-2",
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: alice.userId,
        subjectType: "user",
      },
    ],
    organizationId,
    parentContainerId: root2.state.containerId,
    parentManifestHash: root2.manifestHash,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });

  // D1 cites root1 -> child1; D2 advances ancestor root1 -> root2.
  const d1Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root1.manifestHash, child1.manifestHash].sort(),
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
  const d2Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child2.state.containerId,
      containerManifestHash: child2.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [
      root2.manifestHash,
      child1.manifestHash,
      child2.manifestHash,
    ].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const d2 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 2,
    event: d2Event,
    linkedContainerIds: [
      child1.state.containerId,
      child2.state.containerId,
    ].sort(),
    organizationId,
    previousManifestHash: d1.manifestHash,
  });

  const signedBundle = await signEpoch1BundleWithSigner({
    authorizingManifestHashes: [root1.manifestHash, child1.manifestHash],
    contentKeyCommitment: "0".repeat(64),
    documentId,
    linkSetManifestHash: d1.manifestHash,
    openingContainerManifestHashes: [child1.manifestHash],
    organizationId,
    signer: alice,
  });
  const child1Target = {
    containerId: child1.state.containerId,
    containerKeyEpoch: child1.state.epoch,
    containerKeyEpochId: child1.state.containerKeyEpochId ?? "epoch-1",
    containerManifestHash: child1.manifestHash,
  };
  const database = await createTestExecSql("doc-lineage-advance-positive");
  try {
    const projection: DocumentWriterProjectionResponse = {
      authorizingContainerPaths: [],
      contentKeyBundle: {
        contentKeyCommitment: "0".repeat(64),
        contentKeyEpoch: 1,
        documentId,
        linkSetManifestHash: d2.manifestHash,
        predecessorBridge: null,
        sealedKeyring: null,
        signedBundle,
        targetHash: "0".repeat(64),
        targets: [
          {
            ...child1Target,
            wrappedKey: "wrapped",
            wrappingMetadata: { iv: "iv", suite: "AES-256-GCM" },
          },
        ],
      },
      documentContainerManifestHistory: [root1, root2].map(manifestBundle),
      documentId,
      documentKekTargets: {
        documentId,
        documentKeyTargetHash: "0".repeat(64),
        linkedContainerKeyEpochIds: [],
        linkedContainerManifestHashes: [],
        linkSetManifestHash: d2.manifestHash,
        targets: [],
      },
      documentManifest: manifestBundle(d2),
      documentManifestContainerPaths: [
        [root1, child1].map(manifestBundle),
        [root2, child2].map(manifestBundle),
      ],
      documentManifestHistory: [manifestBundle(d1)],
      policyEvidence: {
        groups: [],
        organization: null,
        organizationPayloads: [],
      },
    };
    const authorization = await verifyDocumentWriterProjectionAuthorization({
      execSql: database.execSql,
      openPrincipalPolicyBundleReader,
      projection,
      resolveUserKey,
    });
    expect(authorization.documentManifestByHash.has(d2.manifestHash)).toBe(
      true,
    );

    // Content WriteHeader against D1 (which cited root1) advancing to root2 succeeds.
    const target = {
      containerId: child1.state.containerId,
      containerKeyEpoch: child1.state.epoch,
      containerKeyEpochId: child1.state.containerKeyEpochId ?? "epoch-1",
      containerManifestHash: child1.manifestHash,
    };
    const targets = [target];
    const targetHash = await computeDocumentContentKeyTargetHash(targets);
    const contentKeyBundle = {
      contentKeyCommitment: "0".repeat(64),
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: d1.manifestHash,
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle,
      targetHash,
      targets: [
        {
          ...target,
          wrappedKey: "wrapped",
          wrappingMetadata: { iv: "iv", suite: "AES-256-GCM" },
        },
      ],
    };
    const advancingHeader = await createWriteHeaderFixture({
      accessManifestHash: d1.manifestHash,
      dependencyManifestHashes: [
        root2.manifestHash,
        child1.manifestHash,
      ].sort(),
      objectId: documentId,
      organizationId,
      signing: alice.keyPair,
      targetHash,
      writerUserId: alice.userId,
    });
    const writeAuth = await documentWriteAuthorizationForHeader({
      allowMissingAuthorization: false,
      authorizationTargets: targets,
      contentKeyBundle,
      dependencyManifestHashes: advancingHeader.dependencyManifestHashes,
      manifestHash: advancingHeader.accessManifestHash,
      plan: {
        documentId,
        documentWriterAuthorization: authorization,
        organizationId,
      },
      targetHash: advancingHeader.targetHash,
    });
    expect(writeAuth).not.toBeNull();
    if (!writeAuth) throw new Error("Expected write authorization");
    expect(
      (
        await verifyWriteHeader({
          authorizationMembership: "referenced",
          documentAuthorization: writeAuth,
          expectedAccessManifestHash: advancingHeader.accessManifestHash,
          expectedObject: {
            objectId: documentId,
            objectKind: "document",
            organizationId,
          },
          expectedTargetHash: advancingHeader.targetHash,
          header: advancingHeader,
          writerPublicKey: alice.keyPair.signingPublicKey,
        })
      ).ok,
    ).toBe(true);
  } finally {
    database.close();
  }
});
