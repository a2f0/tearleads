import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedDocumentAccessEvent } from "../access/accessEvent.testFixtures";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  ContainerAccessLevel,
  DocumentAccessEventBody,
  DocumentPurgeAccessEventBody,
} from "../index";
import { verifyDocumentPurgeEvent } from "../index";
import { createDocumentLinkSetManifestFixture } from "./documentLinkSetManifest.testFixtures";

async function verifyPurgeAsSignerWithAccess(
  signerAccessLevel: ContainerAccessLevel,
) {
  const adminUserId = "admin-user";
  const candidateUserId = "candidate-user";
  const adminSigning = generateSigningSeedAndKeyPair();
  const candidateSigning = generateSigningSeedAndKeyPair();
  const container = await createContainerManifestFixture({
    containerId: "container-a",
    containerKeyEpochId: "container-a-key-epoch-1",
    directGrants: [
      { subjectType: "user", subjectId: adminUserId, accessLevel: "admin" },
      {
        subjectType: "user",
        subjectId: candidateUserId,
        accessLevel: signerAccessLevel,
      },
    ],
    signer: adminSigning,
    signerUserId: adminUserId,
  });
  const documentId = "document-1";
  const initialBody: DocumentAccessEventBody = {
    blobRewraps: [],
    containerId: container.state.containerId,
    containerManifestHash: container.manifestHash,
    eventType: "document.link",
  };
  const initialEvent = await createVerifiedDocumentAccessEvent({
    body: initialBody,
    dependencyManifestHashes: [container.manifestHash],
    objectId: documentId,
    organizationId: container.state.organizationId,
    previousManifestHash: null,
    signer: adminSigning,
    signerUserId: adminUserId,
  });
  const documentManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    event: initialEvent,
    linkedContainerIds: [container.state.containerId],
    organizationId: container.state.organizationId,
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
