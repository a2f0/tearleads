import { expect, test } from "bun:test";
import {
  principalPolicyMatchesReference,
  verifyPrincipalPolicyBundle,
} from "@tearleads/crypto";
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
  createContainerManifestFixture,
  createContainerMaterialId,
  createContainerSuccessor,
  createDocumentAnchor,
  createNoBrickEngineDevice,
  createNoBrickSigner,
  NO_BRICK_ORG_ID,
  referencedGroupHead,
} from "../../../test/helpers/data/noBrickEngineHarness";

/**
 * Projects historical-policy delivery onto NoBrickedDevice using real Rust
 * `verifyPrincipalPolicyBundle` (`tearleads-core`) and `GroupPolicyWarmupStep`
 * + `verify_container_writer_projection_with_memo` (`tearleads-engine-wasm`): fresh
 * devices verify a revoked container whose historical epoch cited a group that
 * subsequently advanced and was deleted from the active directory.
 */

const GROUP_ID = "44444444-4444-4444-8444-444444444444";
const ROOT_ID = "historical-policy-root";

test("fresh devices verify historical container authority after the group advances and is deleted", async () => {
  const alice = await createNoBrickSigner("alice");
  const member = await createNoBrickSigner("member");
  const alicePolicySigner = await createAlignedPolicySigner(alice);
  const memberPolicySigner = await createAlignedPolicySigner(member);

  // Group advances v1 -> v2; the container's historical epoch 1 cites v1 while
  // epoch 2 revokes the group and drops the reference.
  const created = await signPolicyState({
    members: [{ userId: alice.userId }],
    prevStateHash: null,
    principalId: GROUP_ID,
    projection: [policyMember(alicePolicySigner, "admin")],
    signer: alicePolicySigner,
    version: 1,
  });
  const added = await signPolicyState({
    keyEpoch: 2,
    members: [{ userId: alice.userId }, { userId: member.userId }],
    prevStateHash: created.state.stateHash,
    principalId: GROUP_ID,
    projection: [
      policyMember(alicePolicySigner, "admin"),
      policyMember(memberPolicySigner, "member"),
    ],
    signer: alicePolicySigner,
    version: 2,
  });
  const createdRef = referencedGroupHead(created.state);
  const groupBundle = createBundle({
    current: added,
    previous: [created.entry],
  });

  const rootKey1 = await createContainerMaterialId(ROOT_ID, 1);
  const rootKey2 = await createContainerMaterialId(ROOT_ID, 2);
  const root = await createContainerManifestFixture({
    containerId: ROOT_ID,
    containerKeyEpochId: rootKey1,
    directGrants: [
      { accessLevel: "read", subjectId: GROUP_ID, subjectType: "group" },
      { accessLevel: "admin", subjectId: alice.userId, subjectType: "user" },
    ],
    organizationId: NO_BRICK_ORG_ID,
    referencedPrincipalHeads: [createdRef],
    referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const revoked = await createContainerSuccessor({
    body: {
      containerKeyEpochId: rootKey2,
      containerKeyPublicKey: containerWrappingPublicKeyForTest(rootKey2),
      eventType: "container.revoke",
      keyringHash: await fixtureHash("historical-revoked-keyring"),
      parentManifestHash: null,
      predecessorBridgeHash: await fixtureHash("historical-revoked-bridge"),
      referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
      subjectId: GROUP_ID,
      subjectType: "group",
    },
    cited: [root.manifestHash],
    previous: root,
    signer: alice,
    state: (previous) => ({
      containerKeyEpochId: rootKey2,
      directGrants: previous.directGrants.filter(
        (grant) => grant.subjectType !== "group",
      ),
      referencedPrincipalHeads: [],
    }),
  });
  expect(revoked.state.referencedPrincipalHeads).toEqual([]);

  const anchor = await createDocumentAnchor({
    openingPath: [root],
    organizationId: NO_BRICK_ORG_ID,
    signer: alice,
  });

  const recorder = createNoBrickTraceRecorder("historical-policy-delivery", {
    d1: 0,
    d2: 0,
  });
  recorder.record({ action: "AdvanceAuthority" });
  recorder.record({ action: "DropAuthorityReference" });

  for (const deleted of [false, true]) {
    if (deleted) {
      recorder.record({ action: "DeleteAuthority" });
    }
    // Verify the served historical group chain via tearleads-core: even after
    // the group advances to v2 (and after deletion drops it from active state),
    // the signed history authenticates the frozen v1 reference.
    const verifiedPolicy = await verifyPrincipalPolicyBundle({
      bundle: groupBundle,
      signerPublicKeys: [alicePolicySigner],
    });
    expect(verifiedPolicy.ok).toBe(true);
    if (!verifiedPolicy.ok) throw verifiedPolicy.error;
    expect(
      principalPolicyMatchesReference({
        policy: verifiedPolicy.value,
        reference: createdRef,
      }),
    ).toBe(true);

    // Cold device verifies [revoked] (history: [root]) through Rust
    // tearleads-engine-wasm (GroupPolicyWarmupStep + verify_container_writer_projection_with_memo).
    const device = createNoBrickEngineDevice({
      anchor,
      author: alice,
      signers: [alice, member],
    });
    try {
      const outcome = await device.verifyServedPath({
        allBundles: [root, revoked],
        groupHeadsById: new Map([[GROUP_ID, createdRef]]),
        groupHistoricalEnvelopes: new Map([
          [
            created.state.stateHash,
            {
              envelopes: created.memberEnvelopes,
              epoch: created.state.keyEpoch,
              principalId: GROUP_ID,
              principalType: "group",
              stateHash: created.state.stateHash,
            },
          ],
        ]),
        groupPolicyBundles: new Map([
          [
            GROUP_ID,
            {
              ...groupBundle,
              principalId: GROUP_ID,
              principalType: "group",
            },
          ],
        ]),
        levels: [
          {
            createdBy: revoked,
            head: revoked,
            history: [root],
            keyEpoch: 2,
            parentKeyEpochId: null,
          },
        ],
      });
      expect(outcome).toMatchObject({
        incidentCode: null,
        outcome: "accepted",
      });
      recorder.record({
        action: "HonestSync",
        device: deleted ? "d2" : "d1",
        observed: { outcome: outcome.outcome },
      });
    } finally {
      device.close();
    }
  }
  persistNoBrickTrace(recorder.trace());
});
