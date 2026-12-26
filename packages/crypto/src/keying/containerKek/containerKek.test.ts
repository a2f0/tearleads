import { expect, test } from "bun:test";
import { createPrincipalPolicyFixture } from "../containerAccess/containerAccess.testFixtures";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  derivePrincipalRecipientKeyEpochId,
  verifyContainerKekState,
} from "../index";
import { createContainerKeyEpochFixture } from "./containerKek.testFixtures";
import {
  createContainerParentWrapFixture,
  createGroupWrapFixture,
  createKeyedContainerFixture,
  createUserWrapFixture,
  createVerifiedRootContainerKekFixture,
} from "./containerKekScenario.testFixtures";
import { createContainerUserRecipientKey } from "./containerUserRecipientKey.testFixtures";

test("verifyContainerKekState derives user, principal, and parent wrap targets", async () => {
  const parent = await createVerifiedRootContainerKekFixture({
    containerId: "parent-container",
    keyMaterialLabel: "parent-key-epoch-1",
    userId: "parent-user",
  });

  const groupHead = {
    principalType: "group" as const,
    principalId: "group-1",
    version: 1,
    keyEpoch: 1,
    stateHash: await fixtureHash("group-state"),
    keyFingerprint: await fixtureHash("group-key"),
  };
  const childManifest = await createKeyedContainerFixture({
    containerId: "child-container",
    keyMaterialLabel: "child-key-epoch-1",
    directGrants: [
      userGrant("alice", "read"),
      {
        subjectType: "group",
        subjectId: groupHead.principalId,
        accessLevel: "write",
      },
    ],
    parent: parent.manifest,
    referencedPrincipalHeads: [groupHead],
  });
  const aliceKey = await createContainerUserRecipientKey("alice");
  const childKeyEpoch = await createContainerKeyEpochFixture({
    manifest: childManifest,
    parentContainerKeyEpochId: parent.kekState.containerKeyEpochId,
  });
  const childWraps = [
    await createUserWrapFixture(
      childKeyEpoch.id,
      aliceKey,
      childManifest.manifestHash,
    ),
    await createGroupWrapFixture(
      childKeyEpoch.id,
      groupHead,
      childManifest.manifestHash,
    ),
    await createContainerParentWrapFixture(
      childKeyEpoch.id,
      parent.kekState,
      childManifest.manifestHash,
    ),
  ];
  const childKekState = await verifyContainerKekState({
    containerManifest: childManifest,
    keyEpoch: childKeyEpoch,
    parentKekState: parent.kekState,
    parentManifestHistory: [parent.manifest],
    principalPolicies: [createPrincipalPolicyFixture(groupHead)],
    userRecipientKeys: [aliceKey],
    wraps: childWraps,
  });

  expect(childKekState.ok).toBe(true);
  if (childKekState.ok) {
    expect(childKekState.value.recipientTargets).toEqual([
      {
        recipientKind: "container",
        recipientId: parent.kekState.containerId,
        recipientKeyEpochId: parent.kekState.containerKeyEpochId,
        recipientKeyFingerprint: parent.kekState.keyEpochHash,
      },
      {
        recipientKind: "group",
        recipientId: groupHead.principalId,
        recipientKeyEpochId: derivePrincipalRecipientKeyEpochId(groupHead),
        recipientKeyFingerprint: groupHead.keyFingerprint,
      },
      {
        recipientKind: "user",
        recipientId: aliceKey.userId,
        recipientKeyEpochId: aliceKey.recipientKeyEpochId,
        recipientKeyFingerprint: aliceKey.recipientKeyFingerprint,
      },
    ]);
  }
});

test("verifyContainerKekState rejects forged wrap fingerprints and parent edges", async () => {
  const parent = await createVerifiedRootContainerKekFixture({
    containerId: "parent-container-for-reject",
    keyMaterialLabel: "reject-parent-key-epoch-1",
    userId: "parent-user",
  });

  const childManifest = await createKeyedContainerFixture({
    containerId: "child-container-for-reject",
    keyMaterialLabel: "reject-child-key-epoch-1",
    directGrants: [userGrant("alice", "read")],
    parent: parent.manifest,
  });
  const aliceKey = await createContainerUserRecipientKey("alice");
  const childKeyEpoch = await createContainerKeyEpochFixture({
    manifest: childManifest,
    parentContainerKeyEpochId: parent.kekState.containerKeyEpochId,
  });
  const aliceWrap = await createUserWrapFixture(
    childKeyEpoch.id,
    aliceKey,
    childManifest.manifestHash,
  );
  const parentContainerWrap = await createContainerParentWrapFixture(
    childKeyEpoch.id,
    parent.kekState,
    childManifest.manifestHash,
  );

  expectVerificationError(
    await verifyContainerKekState({
      containerManifest: childManifest,
      keyEpoch: childKeyEpoch,
      parentKekState: parent.kekState,
      parentManifestHistory: [parent.manifest],
      userRecipientKeys: [aliceKey],
      wraps: [
        { ...aliceWrap, recipientKeyFingerprint: await fixtureHash("bad") },
        parentContainerWrap,
      ],
    }),
    "hash_mismatch",
  );
  // A child must pin its parent's CURRENT epoch, so no historical parent epoch
  // RECORD is ever served. The historical parent KEY is still reachable through
  // the parent's keyring, which is what lets a descendant pinned to a
  // pre-rotation parent be opened and lazily rekeyed rather than stranded —
  // see `containerKekPath.ts`.
  expectVerificationError(
    await verifyContainerKekState({
      containerManifest: childManifest,
      keyEpoch: {
        ...childKeyEpoch,
        parentContainerKeyEpochId: "wrong-parent-key-epoch",
      },
      parentKekState: parent.kekState,
      parentManifestHistory: [parent.manifest],
      userRecipientKeys: [aliceKey],
      wraps: [aliceWrap, parentContainerWrap],
    }),
    "key_epoch_reuse",
  );
});
