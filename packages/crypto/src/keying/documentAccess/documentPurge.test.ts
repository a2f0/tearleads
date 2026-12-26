import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedDocumentAccessEvent } from "../access/accessEvent.testFixtures";
import {
  createSingleUserContainerFixture,
  userGrant,
} from "../containerAccess/containerAccessScenario.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  ContainerAccessLevel,
  DocumentPurgeAccessEventBody,
} from "../index";
import { verifyDocumentPurgeEvent } from "../index";
import { buildDocumentLinkTransition } from "./documentAccessScenario.testFixtures";

async function verifyPurgeAsSignerWithAccess(
  signerAccessLevel: ContainerAccessLevel,
) {
  const adminUserId = "admin-user";
  const candidateUserId = "candidate-user";
  const candidateSigning = generateSigningSeedAndKeyPair();
  const { container, signer: adminSigning } =
    await createSingleUserContainerFixture({
      containerId: "container-a",
      containerKeyEpochId: "container-a-key-epoch-1",
      userId: adminUserId,
      accessLevel: "admin",
      extraGrants: [userGrant(candidateUserId, signerAccessLevel)],
    });
  const documentId = "document-1";
  const { manifest: documentManifest } = await buildDocumentLinkTransition({
    documentId,
    targetContainer: container,
    linkedContainerIds: [container.state.containerId],
    signer: adminSigning,
    signerUserId: adminUserId,
  });
  const purgeBody: DocumentPurgeAccessEventBody = {
    authorizingContainerManifestHashes: [container.manifestHash],
    containerId: container.state.containerId,
    containerManifestHash: container.manifestHash,
    documentManifestHash: documentManifest.manifestHash,
    eventType: "document.purge",
  };
  const purgeEvent = await createVerifiedDocumentAccessEvent({
    body: purgeBody,
    dependencyManifestHashes: [container.manifestHash],
    objectId: documentId,
    organizationId: container.state.organizationId,
    previousManifestHash: documentManifest.manifestHash,
    signer: candidateSigning,
    signerUserId: candidateUserId,
  });

  return verifyDocumentPurgeEvent({
    authorizingContainerPath: [container],
    documentManifest,
    event: purgeEvent,
    expectedDocumentId: documentId,
  });
}

test("verifyDocumentPurgeEvent requires admin access and refuses write or read signers", async () => {
  for (const level of ["read", "write"] as const) {
    const denied = await verifyPurgeAsSignerWithAccess(level);
    expectVerificationError(denied, "unauthorized");
    if (denied.ok) {
      throw new Error(`Expected ${level} purge verification to fail`);
    }
    expect(denied.error.message).toBe(
      "document.purge authorization signer lacks admin access",
    );
  }
  const adminResult = await verifyPurgeAsSignerWithAccess("admin");
  expect(adminResult.ok).toBe(true);
});
