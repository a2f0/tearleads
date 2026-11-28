import { expect, test } from "bun:test";
import {
  computeAccessEventBodyHash,
  computeAccessEventHash,
  signAccessEvent,
  toFingerprint,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentPurgeProofResponse } from "@tearleads/validators/response";
import {
  createScenario,
  manifestBundle,
} from "../../../../test/helpers/data/ancestorCitationScenario";
import { openPrincipalPolicyBundleReader } from "../../persistence/principalPolicy/principalPolicyBundleRepository";
import { createProjectionCheckpointContext } from "../checkpoints/checkpointContext";
import { authenticateDocumentPurgeArtifacts } from "./documentPurgePrincipalEvidence";
import { verifyPurgeContainerPaths } from "./documentPurgeProofVerification";

test("a purge dependency path cannot replace its authorization path for the same leaf", async () => {
  const scenario = await createScenario();
  const { root1, root2, child1 } = scenario;
  const database = await createTestExecSql("purge-path-precedence");
  try {
    const verified = await verifyPurgeContainerPaths({
      authorizationEvidence: [],
      checkpointContext: createProjectionCheckpointContext({
        execSql: database.execSql,
        openPrincipalPolicyBundleReader,
      }),
      principalPolicyCache: new Map(),
      proof: {
        authorizingContainerPath: [root2, child1].map(manifestBundle),
        documentContainerManifestHistory: [root1].map(manifestBundle),
        documentManifestContainerPaths: [[root1, child1].map(manifestBundle)],
      },
      resolveUserKey: scenario.resolveUserKey,
    });
    expect(
      verified.containerPathByManifestHash
        .get(child1.manifestHash)
        ?.map((head) => head.manifestHash),
    ).toEqual([root2.manifestHash, child1.manifestHash]);
    expect(
      verified.authorizingContainerPath.map((head) => head.manifestHash),
    ).toEqual([root2.manifestHash, child1.manifestHash]);
    expect(
      verified.containerPathByManifestHash
        .get(root1.manifestHash)
        ?.map((head) => head.manifestHash),
    ).toEqual([root1.manifestHash]);
  } finally {
    database.close();
  }
});

test("a purge event cannot regress an ancestor head below the document manifest floor", async () => {
  const scenario = await createScenario();
  const { alice, child1, mallory, root1, root2 } = scenario;
  const documentId = "purge-floor-protected-document";
  const organizationId = root1.state.organizationId;
  const documentEvent = await createVerifiedDocumentAccessEvent({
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
  const documentManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: documentEvent,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
    previousManifestHash: null,
  });
  const purgeBody = {
    authorizingContainerManifestHashes: [
      root1.manifestHash,
      child1.manifestHash,
    ],
    containerId: child1.state.containerId,
    containerManifestHash: child1.manifestHash,
    documentManifestHash: documentManifest.manifestHash,
    eventType: "document.purge" as const,
  };
  const purgeEvent = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash(purgeBody),
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      eventId: "forged-purge-event",
      eventType: "document.purge",
      objectId: documentId,
      objectKind: "document",
      organizationId,
      previousManifestHash: documentManifest.manifestHash,
      signedAt: "2026-04-27T00:00:05.000Z",
      signerDeviceId: "mallory-device",
      signerKeyFingerprint: await toFingerprint(
        mallory.keyPair.signingPublicKey,
      ),
      signerUserId: mallory.userId,
      version: 1,
    },
    mallory.keyPair.signingPrivateKey,
  );
  const database = await createTestExecSql("purge-floor-regression");
  try {
    const proof: DocumentPurgeProofResponse = {
      authorizingContainerPath: [root1, child1].map(manifestBundle),
      documentContainerManifestHistory: [root1, root2].map(manifestBundle),
      documentId,
      documentManifest: manifestBundle(documentManifest),
      documentManifestContainerPaths: [[root2, child1].map(manifestBundle)],
      documentManifestPredecessors: [],
      policyEvidence: {
        groups: [],
        organization: null,
        organizationPayloads: [],
      },
      purgeEvent: {
        body: purgeBody,
        event: { ...purgeEvent },
        eventHash: await computeAccessEventHash(purgeEvent),
      },
      purgedAt: "2026-04-27T00:00:06.000Z",
    };
    const verifiedContainers = new Map(
      [root1, root2, child1].map((head) => [head.manifestHash, head]),
    );
    await expect(
      authenticateDocumentPurgeArtifacts({
        authorizationEvidence: [],
        authorizingContainerPath: [root1, child1],
        checkpointContext: createProjectionCheckpointContext({
          execSql: database.execSql,
          openPrincipalPolicyBundleReader,
        }),
        containerPathByManifestHash: new Map([
          [root1.manifestHash, [root1]],
          [root2.manifestHash, [root2]],
          [child1.manifestHash, [root2, child1]],
        ]),
        enforceLocalCheckpoints: true,
        expectedDocumentId: documentId,
        principalPolicyCache: new Map(),
        proof,
        resolveUserKey: scenario.resolveUserKey,
        verifiedContainerManifests: verifiedContainers,
      }),
    ).rejects.toMatchObject({
      code: "rollback",
      message: expect.stringContaining("does not descend"),
    });
  } finally {
    database.close();
  }
});
