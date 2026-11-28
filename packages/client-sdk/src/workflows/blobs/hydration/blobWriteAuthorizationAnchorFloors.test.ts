import { expect, test } from "bun:test";
import { makeVerifiedBlobKekTargets } from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createScenario } from "../../../../test/helpers/data/ancestorCitationScenario";
import { resolveAnchoredBlobWriteContainerPaths } from "./blobWriteAuthorizationAnchor";

test("resolveAnchoredBlobWriteContainerPaths rejects ancestor regression and accepts advancing heads", async () => {
  const { alice, child1, root1, root2 } = await createScenario();
  const organizationId = root1.state.organizationId;
  const childKeyEpochId = child1.state.containerKeyEpochId;
  if (!childKeyEpochId) throw new Error("Expected child containerKeyEpochId");
  const containerPathByManifestHash = new Map([
    [root1.manifestHash, [root1]],
    [root2.manifestHash, [root2]],
    [child1.manifestHash, [root2, child1]],
  ]);

  // Negative: document manifest cites root2; header regressing to root1 fails.
  const docRegressId = "blob-floor-regress-doc";
  const dRegressEvent = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root2.manifestHash, child1.manifestHash].sort(),
    objectId: docRegressId,
    organizationId,
    previousManifestHash: null,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const dRegress = await createDocumentLinkSetManifestFixture({
    documentId: docRegressId,
    epoch: 1,
    event: dRegressEvent,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
    previousManifestHash: null,
  });
  const targetsFor = (documentId: string, docManifestHash: string) =>
    makeVerifiedBlobKekTargets({
      activeBindingIds: ["binding-1"],
      blobAccessManifestHash: "a".repeat(64),
      blobId: "blob-1",
      blobKeyTargetHash: "b".repeat(64),
      documentManifestHashes: [docManifestHash],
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
    });

  expect(() =>
    resolveAnchoredBlobWriteContainerPaths({
      authorization: {
        containerPathByManifestHash,
        documentManifestByHash: new Map([[dRegress.manifestHash, dRegress]]),
        principalPolicies: [],
      },
      blobKekTargets: targetsFor(docRegressId, dRegress.manifestHash),
      dependencyManifestHashes: [
        root1.manifestHash,
        child1.manifestHash,
      ].sort(),
      documentId: docRegressId,
      organizationId,
    }),
  ).toThrow("does not descend");

  // Positive: document manifest cites root1; honest header advances to root2.
  const docAdvanceId = "blob-floor-advance-doc";
  const dAdvanceEvent = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [root1.manifestHash, child1.manifestHash].sort(),
    objectId: docAdvanceId,
    organizationId,
    previousManifestHash: null,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const dAdvance = await createDocumentLinkSetManifestFixture({
    documentId: docAdvanceId,
    epoch: 1,
    event: dAdvanceEvent,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
    previousManifestHash: null,
  });

  const paths = resolveAnchoredBlobWriteContainerPaths({
    authorization: {
      containerPathByManifestHash,
      documentManifestByHash: new Map([[dAdvance.manifestHash, dAdvance]]),
      principalPolicies: [],
    },
    blobKekTargets: targetsFor(docAdvanceId, dAdvance.manifestHash),
    dependencyManifestHashes: [root2.manifestHash, child1.manifestHash].sort(),
    documentId: docAdvanceId,
    organizationId,
  });
  const pathHashes = paths.map((path) => path.map((head) => head.manifestHash));
  expect(pathHashes).toHaveLength(2);
  expect(pathHashes).toEqual(
    expect.arrayContaining([
      [root2.manifestHash],
      [root2.manifestHash, child1.manifestHash],
    ]),
  );
});
