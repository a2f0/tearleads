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
  grantBy,
  manifestBundle,
} from "../../../../../test/helpers/data/ancestorCitationScenario";
import { signEpoch1BundleWithSigner } from "../../../../../test/helpers/data/signedContentKeyBundleFixture";
import { verifyDocumentWriterProjectionAuthorization } from "../../../keyingProjectionVerification";
import { KeyingCheckpointRepository } from "../../../persistence/keyingCheckpoints/keyingCheckpointRepository";
import { openPrincipalPolicyBundleReader } from "../../../persistence/principalPolicy/principalPolicyBundleRepository";
import {
  authorizationTargetsForUpdate,
  documentWriteAuthorizationForHeader,
} from "./syncResponseAuthorization";

test("a new-to-device document head and its historical write retain cited ancestor authority", async () => {
  const scenario = await createScenario();
  const { alice, mallory, child1, root1, root2 } = scenario;
  if (!child1.state.containerKeyEpochId)
    throw new Error("Expected child key epoch");
  const child2 = await grantBy({
    cited: [root2.manifestHash, child1.manifestHash],
    previous: child1,
    signer: alice,
    subjectId: "another-reader",
  });
  const documentId = "historical-write-document";
  const organizationId = root1.state.organizationId;
  const event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      eventType: "document.link",
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
    },
    dependencyManifestHashes: [root1.manifestHash, child1.manifestHash],
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: mallory.keyPair,
    signerUserId: mallory.userId,
  });
  const document = await createDocumentLinkSetManifestFixture({
    documentId,
    event,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
  });
  const targets = [
    {
      containerId: child1.state.containerId,
      containerKeyEpoch: 1,
      containerKeyEpochId: child1.state.containerKeyEpochId,
      containerManifestHash: child1.manifestHash,
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const contentKeyBundle = {
    documentId,
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: document.manifestHash,
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle: await signEpoch1BundleWithSigner({
      authorizingManifestHashes: [root1.manifestHash, child1.manifestHash],
      contentKeyCommitment: "c".repeat(64),
      documentId,
      linkSetManifestHash: document.manifestHash,
      openingContainerManifestHashes: [child1.manifestHash],
      organizationId,
      signer: mallory,
    }),
    targetHash,
    targets: targets.map((target) => ({
      ...target,
      wrappedKey: "unused-by-authorization",
      wrappingMetadata: {},
    })),
  };
  const projection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    documentId,
    documentManifest: {
      event: {
        body: event.body,
        event: { ...event.event },
        eventHash: event.eventHash,
      },
      manifest: { ...document.manifest },
      manifestHash: document.manifestHash,
      state: { ...document.state },
    },
    documentManifestHistory: [],
    // Only the newer path is grouped. The old target and its parent are real
    // signed predecessors verified recursively, not synthetic branded heads.
    documentManifestContainerPaths: [[root2, child2].map(manifestBundle)],
    documentContainerManifestHistory: [root1, child1].map(manifestBundle),
    authorizingContainerPaths: [],
    contentKeyBundle,
    documentKekTargets: {
      documentId,
      documentKeyTargetHash: targetHash,
      linkSetManifestHash: document.manifestHash,
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      linkedContainerManifestHashes: [child1.manifestHash],
      targets,
    },
  };
  const database = await createTestExecSql("historical-write-authorization");
  try {
    const source = await verifyDocumentWriterProjectionAuthorization({
      execSql: database.execSql,
      openPrincipalPolicyBundleReader,
      projection,
      resolveUserKey: scenario.resolveUserKey,
    });
    // The current document head is accepted and pinned at its historical
    // citations despite the served root's later revocation. Distinguishing a
    // delayed honest head from a server-assisted later forgery is #1555 scope.
    expect(
      (
        await new KeyingCheckpointRepository(
          database.execSql,
        ).loadAccessManifestCheckpoint("document", organizationId, documentId)
      )?.manifestHash,
    ).toBe(document.manifestHash);
    const authorization = await documentWriteAuthorizationForHeader({
      allowMissingAuthorization: false,
      authorizationTargets: targets,
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      contentKeyBundle,
      manifestHash: document.manifestHash,
      plan: { documentId, organizationId, documentWriterAuthorization: source },
      targetHash,
    });
    if (!authorization) throw new Error("Expected historical authorization");
    // An update served without its target set is refilled from the bundle
    // this sync expected; it authorizes only a header committing to that set.
    const plan = {
      documentId,
      documentWriterAuthorization: source,
      organizationId,
      sourceContentKeyBundle: contentKeyBundle,
    };
    const refilled = authorizationTargetsForUpdate({}, plan);
    const refilledInput = {
      allowMissingAuthorization: false,
      authorizationTargets: refilled,
      contentKeyBundle,
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      manifestHash: document.manifestHash,
      plan,
    };
    expect(
      await documentWriteAuthorizationForHeader({
        ...refilledInput,
        targetHash,
      }),
    ).toEqual(authorization);
    await expect(
      documentWriteAuthorizationForHeader({
        ...refilledInput,
        targetHash: "a-target-hash-the-sync-did-not-expect",
      }),
    ).rejects.toThrow("write targets are not canonical");
    expect(
      authorization.authorizingContainerPaths
        .find((path) => path.at(-1)?.manifestHash === child1.manifestHash)
        ?.map((head) => head.manifestHash),
    ).toEqual([root1.manifestHash, child1.manifestHash]);
    expect(child1.state.directGrants).toEqual([]);
    const header = await createWriteHeaderFixture({
      dependencyManifestHashes: [root1.manifestHash, child1.manifestHash],
      accessManifestHash: document.manifestHash,
      objectId: documentId,
      organizationId,
      signing: mallory.keyPair,
      targetHash,
      writerUserId: mallory.userId,
    });
    const input = {
      header,
      expectedAccessManifestHash: document.manifestHash,
      expectedTargetHash: targetHash,
      writerPublicKey: mallory.keyPair.signingPublicKey,
    };
    expect(
      (
        await verifyWriteHeader({
          ...input,
          documentAuthorization: authorization,
        })
      ).ok,
    ).toBe(true);
    // Substituting paths without changing the signed citations is refused.
    for (const path of [[child1], [root2, child1]]) {
      const refused = await verifyWriteHeader({
        ...input,
        documentAuthorization: {
          ...authorization,
          authorizingContainerPaths: [path],
        },
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("hash_mismatch");
    }
    // Matching signatures must still fail authority: root2 revoked Mallory,
    // and root1 alone does not reach the document's committed child target.
    for (const path of [[root2, child1], [root1]]) {
      const dependencyManifestHashes = path
        .map((head) => head.manifestHash)
        .sort();
      const citedAuthorization = await documentWriteAuthorizationForHeader({
        allowMissingAuthorization: false,
        authorizationTargets: targets,
        contentKeyBundle,
        dependencyManifestHashes,
        manifestHash: document.manifestHash,
        plan: {
          documentId,
          organizationId,
          documentWriterAuthorization: source,
        },
        targetHash,
      });
      if (!citedAuthorization) throw new Error("Expected cited authorization");
      const correctlyCitedHeader = await createWriteHeaderFixture({
        accessManifestHash: document.manifestHash,
        dependencyManifestHashes,
        objectId: documentId,
        organizationId,
        signing: mallory.keyPair,
        targetHash,
        writerUserId: mallory.userId,
      });
      const refused = await verifyWriteHeader({
        ...input,
        documentAuthorization: citedAuthorization,
        header: correctlyCitedHeader,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok)
        expect(refused.error.code).toBe(
          path.length === 1 ? "object_mismatch" : "unauthorized",
        );
    }
  } finally {
    database.close();
  }
});
