import { expect, test } from "bun:test";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import { fixtureHash } from "@tearleads/crypto/canonical-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import {
  createBundle,
  policyMember,
  signPolicyState,
} from "@tearleads/crypto/principal-policy-test-fixtures";
import {
  createNoBrickTraceRecorder,
  persistNoBrickTrace,
} from "@tearleads/test-utils";
import {
  createAlignedPolicySigner,
  createChildContainerFixture,
  createContainerManifestFixture,
  createContainerMaterialId,
  createContainerSuccessor,
  createDocumentAnchor,
  createNoBrickEngineDevice,
  createNoBrickSigner,
  grantUserOnContainer,
  NO_BRICK_ORG_ID,
  referencedGroupHead,
} from "../../../test/helpers/data/noBrickEngineHarness";

/**
 * Projects a group-authored late-delivery scenario onto NoBrickedDevice using
 * the real Rust `GroupPolicyWarmupStep` + `verify_container_writer_projection_with_memo`
 * + `enforce_and_advance_projection_checkpoints` inside `tearleads-engine-wasm`.
 */

const GROUP_ID = "33333333-3333-4333-8333-333333333333";
const ROOT_ID = "group-root";
const CHILD_ID = "group-child";

test("a cold device accepts a child signed by a since-removed group admin and refuses post-removal forgery", async () => {
  const alice = await createNoBrickSigner("alice");
  const mallory = await createNoBrickSigner("mallory");
  const peer1 = await createNoBrickSigner("peer-1");
  const peer2 = await createNoBrickSigner("peer-2");

  const alignedAlicePolicySigner = await createAlignedPolicySigner(alice);
  const malloryPolicySigner = await createAlignedPolicySigner(mallory);

  // Group v1 includes Mallory as admin; v2 removes Mallory.
  const groupV1 = await signPolicyState({
    members: [{ userId: alice.userId }, { userId: mallory.userId }],
    prevStateHash: null,
    principalId: GROUP_ID,
    projection: [
      policyMember(alignedAlicePolicySigner, "admin"),
      policyMember(malloryPolicySigner, "admin"),
    ],
    signer: alignedAlicePolicySigner,
    version: 1,
  });
  const groupV2 = await signPolicyState({
    keyEpoch: 2,
    members: [{ userId: alice.userId }],
    prevStateHash: groupV1.state.stateHash,
    principalId: GROUP_ID,
    projection: [policyMember(alignedAlicePolicySigner, "admin")],
    signer: alignedAlicePolicySigner,
    version: 2,
  });
  const groupBundle = createBundle({
    current: groupV2,
    previous: [groupV1.entry],
  });
  const firstHead = referencedGroupHead(groupV1.state);
  const currentHead = referencedGroupHead(groupV2.state);

  const rootKey1 = await createContainerMaterialId(ROOT_ID, 1);
  const rootKey2 = await createContainerMaterialId(ROOT_ID, 2);
  const childKey1 = await createContainerMaterialId(CHILD_ID, 1);

  const root1 = await createContainerManifestFixture({
    containerId: ROOT_ID,
    containerKeyEpochId: rootKey1,
    directGrants: [
      { accessLevel: "admin", subjectId: GROUP_ID, subjectType: "group" },
      { accessLevel: "admin", subjectId: alice.userId, subjectType: "user" },
    ],
    organizationId: NO_BRICK_ORG_ID,
    referencedPrincipalHeads: [firstHead],
    referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const child1 = await createChildContainerFixture({
    childId: CHILD_ID,
    keyEpochId: childKey1,
    organizationId: NO_BRICK_ORG_ID,
    parent: root1,
    signer: alice,
  });
  // Mallory grants peer1 while still in group v1 (cited via root1).
  const child2 = await grantUserOnContainer({
    cited: [root1.manifestHash, child1.manifestHash],
    previous: child1,
    signer: mallory,
    subject: peer1,
  });
  // Root rekeys to adopt group v2 (which removed Mallory).
  const root2 = await createContainerSuccessor({
    body: {
      containerKeyEpochId: rootKey2,
      containerKeyPublicKey: containerWrappingPublicKeyForTest(rootKey2),
      eventType: "container.rekey",
      keyringHash: await fixtureHash("group-root2-keyring"),
      parentManifestHash: null,
      predecessorBridgeHash: await fixtureHash("group-root2-bridge"),
      referencedPrincipalHeads: [currentHead],
      referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
    },
    cited: [root1.manifestHash],
    previous: root1,
    signer: alice,
    state: () => ({
      containerKeyEpochId: rootKey2,
      referencedPrincipalHeads: [currentHead],
    }),
  });

  const anchor = await createDocumentAnchor({
    openingPath: [root1, child1],
    organizationId: NO_BRICK_ORG_ID,
    signer: alice,
  });
  const recorder = createNoBrickTraceRecorder("container-group-late-delivery", {
    d1: 0,
  });
  recorder.record({ action: "CommitDependent", late: true });
  recorder.record({ action: "RevokeLateSigner" });

  const device = createNoBrickEngineDevice({
    anchor,
    author: alice,
    signers: [alice, mallory, peer1, peer2],
  });
  const groupPolicyBundles = new Map<string, Readonly<Record<string, unknown>>>(
    [
      [
        GROUP_ID,
        {
          ...groupBundle,
          principalId: GROUP_ID,
          principalType: "group",
        },
      ],
    ],
  );
  const groupHeadsById = new Map<string, ReferencedPrincipalHead>([
    [GROUP_ID, currentHead],
  ]);
  const groupHistoricalEnvelopes = new Map<
    string,
    Readonly<Record<string, unknown>>
  >([
    [
      groupV1.state.stateHash,
      {
        envelopes: groupV1.memberEnvelopes,
        epoch: groupV1.state.keyEpoch,
        principalId: GROUP_ID,
        principalType: "group",
        stateHash: groupV1.state.stateHash,
      },
    ],
  ]);
  try {
    // Cold device verifies [root2, child2]: GroupPolicyWarmupStep fetches the
    // 2-state group bundle, verifies v1 -> v2, and accepts Mallory's historical
    // grant under root1's group v1 reference.
    const honest = await device.verifyServedPath({
      allBundles: [root1, root2, child1, child2],
      groupHeadsById,
      groupHistoricalEnvelopes,
      groupPolicyBundles,
      levels: [
        {
          createdBy: root2,
          head: root2,
          history: [root1],
          keyEpoch: 2,
          parentKeyEpochId: null,
        },
        {
          createdBy: child1,
          head: child2,
          history: [child1],
          keyEpoch: 1,
          parentKeyEpochId: rootKey1,
        },
      ],
    });
    expect(honest).toMatchObject({ incidentCode: null, outcome: "accepted" });
    recorder.record({
      action: "HonestSync",
      device: "d1",
      observed: { outcome: honest.outcome },
    });

    // Mallory forges a successor citing root2 (which points at group v2).
    const forged = await grantUserOnContainer({
      cited: [root2.manifestHash, child2.manifestHash],
      previous: child2,
      signer: mallory,
      subject: peer2,
    });
    const refused = await device.verifyServedPath({
      allBundles: [root1, root2, child1, child2, forged],
      groupHeadsById,
      groupHistoricalEnvelopes,
      groupPolicyBundles,
      levels: [
        {
          createdBy: root2,
          head: root2,
          history: [root1],
          keyEpoch: 2,
          parentKeyEpochId: null,
        },
        {
          createdBy: child1,
          head: forged,
          history: [child1, child2],
          keyEpoch: 1,
          parentKeyEpochId: rootKey1,
        },
      ],
    });
    expect(refused).toMatchObject({
      incidentCode: "unauthorized",
      outcome: "refused",
    });
    recorder.record({
      action: "Verify",
      device: "d1",
      observed: { outcome: refused.outcome },
      projection: {
        authority: root2.state.epoch,
        cited: root2.state.epoch,
        head: forged.state.epoch,
        honestPrefix: child2.state.epoch,
        late: true,
      },
    });
    persistNoBrickTrace(recorder.trace());
  } finally {
    device.close();
  }
});
