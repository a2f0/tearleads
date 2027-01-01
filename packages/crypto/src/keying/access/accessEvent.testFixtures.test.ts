import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerified } from "../core/verificationError.testFixtures";
import { type VerifiedAccessEvent, verifySignedAccessEvent } from "../index";
import {
  createVerifiedContainerAccessEvent,
  createVerifiedDocumentAccessEvent,
} from "./accessEvent.testFixtures";

// The fixture brands its own event as verified without running the verifier;
// this pins that shortcut to what the verifier returns for the same event.
async function expectVerifierAgrees(
  verified: VerifiedAccessEvent,
  signer: ReturnType<typeof generateSigningSeedAndKeyPair>,
) {
  const result = await verifySignedAccessEvent({
    body: verified.body,
    event: verified.event,
    signerPublicKey: signer.signingPublicKey,
  });
  expect(expectVerified(result)).toEqual(verified);
}

test("a fixture-verified access event equals the verifier's result", async () => {
  const signer = generateSigningSeedAndKeyPair();
  const verified = await createVerifiedContainerAccessEvent({
    body: {
      containerKeyEpochId: "child-key-epoch-1",
      containerKeyPublicKey:
        containerWrappingPublicKeyForTest("child-key-epoch-1"),
      directGrants: [
        { accessLevel: "admin", subjectId: "user-1", subjectType: "user" },
      ],
      eventType: "container.create",
      metadataDocumentId: "child-metadata-document",
      parentContainerId: "parent-container",
      parentManifestHash: await fixtureHash("parent-manifest"),
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [
        await createReferencedUserDeviceHead("user-1"),
      ],
      systemSlot: null,
    },
    dependencyManifestHashes: [
      await fixtureHash("dependency-b"),
      await fixtureHash("dependency-a"),
    ],
    objectId: "child-container",
    organizationId: "organization-1",
    previousManifestHash: null,
    signer,
    signerUserId: "user-1",
  });

  await expectVerifierAgrees(verified, signer);
});

test("a fixture-verified document access event equals the verifier's result", async () => {
  const signer = generateSigningSeedAndKeyPair();
  const containerManifestHash = await fixtureHash("container-manifest");
  const verified = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: "container-1",
      containerManifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [containerManifestHash],
    objectId: "document-1",
    organizationId: "organization-1",
    previousManifestHash: null,
    signer,
    signerUserId: "user-1",
  });

  await expectVerifierAgrees(verified, signer);
});
