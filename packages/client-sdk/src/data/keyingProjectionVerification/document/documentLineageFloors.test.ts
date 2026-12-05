import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  verifyWriteHeader,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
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
import {
  assertContainerHeadsDescendFromFloors,
  collectDocumentManifestFloorHashes,
} from "./documentDependencyPaths";
import { verifyDocumentWriterProjectionAuthorization } from "./documentProjectionVerification";

test("rejects document link transition that regresses an ancestor container head below a prior manifest citation", async () => {
  const { alice, child1, mallory, resolveUserKey, root1, root2 } =
    await createScenario();
  const organizationId = root1.state.organizationId;
  const documentId = "doc-lineage-regression-link";

  // D@e1 created by Alice under [root2, child1], after Mallory was revoked at root2.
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
  const d1Manifest = await createDocumentLinkSetManifestFixture({
    documentId,
    event: d1Event,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
  });

  // Mallory attempts to forge D@e2 regressing root2 -> root1.
  const forgedD2Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: root1.state.containerId,
      containerManifestHash: root1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root1.manifestHash, child1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d1Manifest.manifestHash,
    signer: mallory.keyPair,
    signerUserId: mallory.userId,
  });
  const forgedD2Manifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 2,
    event: forgedD2Event,
    linkedContainerIds: [
      child1.state.containerId,
      root1.state.containerId,
    ].sort(),
    organizationId,
    previousManifestHash: d1Manifest.manifestHash,
  });

  const target = {
    containerId: child1.state.containerId,
    containerKeyEpoch: 1,
    containerKeyEpochId: child1.state.containerKeyEpochId ?? "child-epoch-1",
    containerManifestHash: child1.manifestHash,
  };
  const targetHash = await computeDocumentContentKeyTargetHash([target]);
  const projection: DocumentWriterProjectionResponse = {
    authorizingContainerPaths: [],
    contentKeyBundle: {
      contentKeyCommitment: "c".repeat(64),
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: forgedD2Manifest.manifestHash,
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle: await signEpoch1BundleWithSigner({
        authorizingManifestHashes: [root2.manifestHash, child1.manifestHash],
        contentKeyCommitment: "c".repeat(64),
        documentId,
        linkSetManifestHash: d1Manifest.manifestHash,
        openingContainerManifestHashes: [child1.manifestHash],
        organizationId,
        signer: alice,
      }),
      targetHash,
      targets: [{ ...target, wrappedKey: "wrapped", wrappingMetadata: {} }],
    },
    documentContainerManifestHistory: [root1].map(manifestBundle),
    documentId,
    documentKekTargets: {
      documentId,
      documentKeyTargetHash: targetHash,
      linkSetManifestHash: forgedD2Manifest.manifestHash,
      linkedContainerKeyEpochIds: [target.containerKeyEpochId],
      linkedContainerManifestHashes: [child1.manifestHash],
      targets: [target],
    },
    documentManifest: manifestBundle(forgedD2Manifest),
    documentManifestContainerPaths: [
      [root2, child1].map(manifestBundle),
      [root1, child1].map(manifestBundle),
    ],
    documentManifestHistory: [manifestBundle(d1Manifest)],
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [],
    },
  };

  const database = await createTestExecSql("doc-lineage-regression-link");
  try {
    await expect(
      verifyDocumentWriterProjectionAuthorization({
        execSql: database.execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey,
      }),
    ).rejects.toMatchObject({ code: "rollback" });
  } finally {
    database.close();
  }
});

test("rejects content WriteHeader that regresses an ancestor container head below its document manifest citation", async () => {
  const { alice, child1, mallory, resolveUserKey, root1, root2 } =
    await createScenario();
  const organizationId = root1.state.organizationId;
  const documentId = "doc-lineage-regression-write-header";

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
  const d1Manifest = await createDocumentLinkSetManifestFixture({
    documentId,
    event: d1Event,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
  });

  const targets = [
    {
      containerId: child1.state.containerId,
      containerKeyEpoch: 1,
      containerKeyEpochId: child1.state.containerKeyEpochId ?? "child-epoch-1",
      containerManifestHash: child1.manifestHash,
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const contentKeyBundle = {
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    documentId,
    linkSetManifestHash: d1Manifest.manifestHash,
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle: await signEpoch1BundleWithSigner({
      authorizingManifestHashes: [root2.manifestHash, child1.manifestHash],
      contentKeyCommitment: "c".repeat(64),
      documentId,
      linkSetManifestHash: d1Manifest.manifestHash,
      openingContainerManifestHashes: [child1.manifestHash],
      organizationId,
      signer: alice,
    }),
    targetHash,
    targets: targets.map((t) => ({
      ...t,
      wrappedKey: "wrapped",
      wrappingMetadata: {},
    })),
  };

  const projection: DocumentWriterProjectionResponse = {
    authorizingContainerPaths: [],
    contentKeyBundle,
    documentContainerManifestHistory: [root1].map(manifestBundle),
    documentId,
    documentKekTargets: {
      documentId,
      documentKeyTargetHash: targetHash,
      linkSetManifestHash: d1Manifest.manifestHash,
      linkedContainerKeyEpochIds: [targets[0]?.containerKeyEpochId ?? ""],
      linkedContainerManifestHashes: [child1.manifestHash],
      targets,
    },
    documentManifest: manifestBundle(d1Manifest),
    documentManifestContainerPaths: [
      [root2, child1].map(manifestBundle),
      [root1, child1].map(manifestBundle),
    ],
    documentManifestHistory: [],
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [],
    },
  };

  const database = await createTestExecSql("doc-lineage-regression-header");
  try {
    const source = await verifyDocumentWriterProjectionAuthorization({
      execSql: database.execSql,
      openPrincipalPolicyBundleReader,
      projection,
      resolveUserKey,
    });
    const forgedHeader = await createWriteHeaderFixture({
      accessManifestHash: d1Manifest.manifestHash,
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      objectId: documentId,
      organizationId,
      signing: mallory.keyPair,
      targetHash,
      writerUserId: mallory.userId,
    });
    await expect(
      documentWriteAuthorizationForHeader({
        allowMissingAuthorization: false,
        authorizationTargets: targets,
        contentKeyBundle,
        dependencyManifestHashes: forgedHeader.dependencyManifestHashes,
        manifestHash: forgedHeader.accessManifestHash,
        plan: {
          documentId,
          documentWriterAuthorization: source,
          organizationId,
        },
        targetHash: forgedHeader.targetHash,
      }),
    ).rejects.toMatchObject({ code: "rollback" });

    // Honest WriteHeader citing [root2, child1] by Alice still succeeds.
    const honestHeader = await createWriteHeaderFixture({
      accessManifestHash: d1Manifest.manifestHash,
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
    const honestAuthorization = await documentWriteAuthorizationForHeader({
      allowMissingAuthorization: false,
      authorizationTargets: targets,
      contentKeyBundle,
      dependencyManifestHashes: honestHeader.dependencyManifestHashes,
      manifestHash: honestHeader.accessManifestHash,
      plan: {
        documentId,
        documentWriterAuthorization: source,
        organizationId,
      },
      targetHash: honestHeader.targetHash,
    });
    expect(honestAuthorization).not.toBeNull();
    if (!honestAuthorization) throw new Error("Expected honest authorization");
    expect(
      (
        await verifyWriteHeader({
          authorizationMembership: "referenced",
          documentAuthorization: honestAuthorization,
          expectedAccessManifestHash: honestHeader.accessManifestHash,
          expectedObject: {
            objectId: documentId,
            objectKind: "document",
            organizationId,
          },
          expectedTargetHash: honestHeader.targetHash,
          header: honestHeader,
          writerPublicKey: alice.keyPair.signingPublicKey,
        })
      ).ok,
    ).toBe(true);
  } finally {
    database.close();
  }
});

test("floor verification fails closed when a floor container manifest or document predecessor is missing", async () => {
  const { alice, child1, root1, root2 } = await createScenario();
  const organizationId = root1.state.organizationId;
  const documentId = "doc-lineage-fail-closed";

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
  const d2Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root2.manifestHash, child1.manifestHash].sort(),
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
    linkedContainerIds: [child1.state.containerId],
    organizationId,
    previousManifestHash: d1.manifestHash,
  });

  // Missing non-checkpoint document predecessor must throw missing_dependency, not stop early.
  expect(() =>
    collectDocumentManifestFloorHashes({
      headManifest: d2,
      verifiedByHash: new Map([[d2.manifestHash, d2]]),
    }),
  ).toThrow("missing predecessor");

  // Pinned checkpoint predecessor stops cleanly.
  expect(
    collectDocumentManifestFloorHashes({
      headManifest: d2,
      trustedPredecessorByHash: new Map([[d1.manifestHash, d1]]),
      verifiedByHash: new Map([[d2.manifestHash, d2]]),
    }),
  ).toEqual([root2.manifestHash, child1.manifestHash].sort());

  // Omitted floor container manifest in evidence map must throw missing_dependency, not skip.
  expect(() =>
    assertContainerHeadsDescendFromFloors({
      citedByContainerId: new Map([[root1.state.containerId, root1]]),
      floorManifestHashes: [root2.manifestHash],
      label: "Document event",
      manifestsByHash: new Map([[root1.manifestHash, root1]]),
    }),
  ).toThrow("missing container manifest");
});
