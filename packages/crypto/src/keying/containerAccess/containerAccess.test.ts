import { expect, test } from "bun:test";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  ContainerCreateAccessEventBody,
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "../index";
import {
  verifyContainerAccessManifest,
  verifyContainerParentEdge,
} from "../index";
import { createContainerManifestFixture } from "./containerAccess.testFixtures";
import {
  createGrantBody,
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerCreateTransition,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

function childCreateBody(input: {
  readonly parent: VerifiedContainerAccessManifest;
  readonly parentManifestHash?: string;
  readonly directGrants: readonly ContainerDirectGrant[];
  readonly referencedUserDeviceHeads: ContainerCreateAccessEventBody["referencedUserDeviceHeads"];
}): ContainerCreateAccessEventBody {
  return {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest("child-key-epoch-1"),
    systemSlot: null,
    eventType: "container.create",
    parentContainerId: input.parent.state.containerId,
    parentManifestHash: input.parentManifestHash ?? input.parent.manifestHash,
    metadataDocumentId: "child-metadata-document",
    containerKeyEpochId: "child-key-epoch-1",
    directGrants: [...input.directGrants],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [...input.referencedUserDeviceHeads],
  };
}

function createParentContainer(userId: string, accessLevel: "admin" | "read") {
  return createSingleUserContainerFixture({
    containerId: "parent-container",
    containerKeyEpochId: "parent-key-epoch-1",
    userId,
    accessLevel,
  });
}

function verifyChildCreate(input: {
  readonly parent: VerifiedContainerAccessManifest;
  readonly signer: Awaited<ReturnType<typeof createParentContainer>>["signer"];
  readonly signerUserId: string;
  readonly parentManifestHash?: string;
  readonly directGrants: readonly ContainerDirectGrant[];
  readonly referencedUserDeviceHeads: ContainerCreateAccessEventBody["referencedUserDeviceHeads"];
}) {
  return verifyContainerCreateTransition({
    containerId: "child-container",
    organizationId: input.parent.state.organizationId,
    body: childCreateBody(input),
    signer: input.signer,
    signerUserId: input.signerUserId,
    parentContainerPath: [input.parent],
  });
}

test("verifyContainerAccessManifest accepts a signed child create under a writable parent", async () => {
  const adminUserId = "admin-user";
  const { container: parent, signer: adminSigning } =
    await createParentContainer(adminUserId, "admin");
  const adminHead = await createReferencedUserDeviceHead(adminUserId);
  const { event, manifestHash, result } = await verifyChildCreate({
    parent,
    signer: adminSigning,
    signerUserId: adminUserId,
    directGrants: [userGrant(adminUserId, "admin")],
    referencedUserDeviceHeads: [adminHead],
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.state.parentManifestHash).toBe(parent.manifestHash);
  }

  // A request that carries only the hash: the verifier derives the manifest
  // and reaches the same verified result, and still refuses another hash.
  const derived = await verifyContainerAccessManifest({
    expectedManifestHash: manifestHash,
    event,
    parentContainerPath: [parent],
  });
  expect(derived).toEqual(result);
  expectVerificationError(
    await verifyContainerAccessManifest({
      expectedManifestHash: await fixtureHash("another-manifest"),
      event,
      parentContainerPath: [parent],
    }),
    "hash_mismatch",
  );
});

test("verifyContainerAccessManifest rejects child create signed without parent write access", async () => {
  const readerUserId = "reader-user";
  const { container: parent, signer: readerSigning } =
    await createParentContainer(readerUserId, "read");
  const readerHead = await createReferencedUserDeviceHead(readerUserId);
  const { result } = await verifyChildCreate({
    parent,
    signer: readerSigning,
    signerUserId: readerUserId,
    directGrants: [userGrant(readerUserId, "admin")],
    referencedUserDeviceHeads: [readerHead],
  });

  expectVerificationError(result, "unauthorized");
});

test("verifyContainerAccessManifest rejects parent manifest hash mismatches", async () => {
  const adminUserId = "admin-user";
  const { container: parent, signer: adminSigning } =
    await createParentContainer(adminUserId, "admin");
  const { result } = await verifyChildCreate({
    parent,
    signer: adminSigning,
    signerUserId: adminUserId,
    parentManifestHash: await fixtureHash("wrong-parent-manifest"),
    directGrants: [],
    referencedUserDeviceHeads: [],
  });

  expectVerificationError(result, "missing_dependency");
});

test("parent sharing does not require descendant container manifest rewrites", async () => {
  const adminUserId = "admin-user";
  const aliceUserId = "alice-user";
  const { container: parent, signer: adminSigning } =
    await createParentContainer(adminUserId, "admin");
  const child = await createContainerManifestFixture({
    containerId: "child-container",
    containerKeyEpochId: "child-key-epoch-1",
    directGrants: [],
    parentContainerId: parent.state.containerId,
    parentManifestHash: parent.manifestHash,
    signer: adminSigning,
    signerUserId: adminUserId,
  });
  const childManifestHashBeforeParentShare = child.manifestHash;
  const aliceHead = await createReferencedUserDeviceHead(aliceUserId);
  const body = createGrantBody(
    parent,
    userGrant(aliceUserId, "read"),
    aliceHead,
  );
  const { result: parentAfterShare } = await verifyContainerNextTransition({
    previous: parent,
    body,
    signer: adminSigning,
    signerUserId: adminUserId,
    stateOverrides: {
      directGrants: [...parent.state.directGrants, body.grant],
      referencedUserDeviceHeads: [
        ...parent.state.referencedUserDeviceHeads,
        aliceHead,
      ],
    },
  });

  expect(parentAfterShare.ok).toBe(true);
  if (!parentAfterShare.ok) {
    throw parentAfterShare.error;
  }

  expect(child.manifestHash).toBe(childManifestHashBeforeParentShare);
  expect(
    verifyContainerParentEdge({
      child,
      parentHistory: [parentAfterShare.value, parent],
    }).ok,
  ).toBe(true);
});
