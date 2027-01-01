import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import { computeUserIdentityBundleFingerprint } from "../../identity/userIdentityBundle";
import type { PrincipalProjectionMember } from "../../principalState/principalState";
import {
  getPrincipalPolicyTransitionMismatch,
  verifyPrincipalPolicyBundle,
  verifyPrincipalPolicySnapshot,
} from "../index";
import {
  policyCheckpointOf,
  policyReferenceOf,
  signInitialPolicyState,
  signNextPolicyState,
  verifySignedPolicyChain,
} from "./principalPolicyScenario.testFixtures";
import {
  createBundle,
  createPolicySigner,
  expectVerificationError,
  policyMember,
} from "./principalPolicyTestFixtures";

type Signed = Awaited<ReturnType<typeof signNextPolicyState>>;

/** `next` after `first`, both signed by `signer`. */
const verifyStep = (
  first: Signed,
  next: Signed,
  signer: Awaited<ReturnType<typeof createPolicySigner>>,
) =>
  verifySignedPolicyChain({
    current: next,
    previous: [first.entry],
    signerPublicKeys: [signer],
  });

/** A group of `signer`, its admin, and Bob, signed with `principalKeyPair`. */
async function signGroupWithBob(
  principalId: string,
  principalKeyPair = generateKemSeedAndKeyPair(),
) {
  const signer = await createPolicySigner();
  const bob = await createPolicySigner("user-bob");
  const first = await signInitialPolicyState({
    principalId,
    principalKeyPair,
    projection: [policyMember(signer, "admin"), policyMember(bob)],
    signer,
  });
  return { bob, first, principalKeyPair, signer };
}

test("policy signer fixtures commit their actual signing and KEM identity", async () => {
  const signer = await createPolicySigner("fixture-user");
  expect(signer.identityBundleFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(signer.identityBundleFingerprint).toBe(
    await computeUserIdentityBundleFingerprint({
      identityTrustDomain: "https://api.example.test",
      userId: signer.userId,
      signingPublicKey: signer.signingPublicKey,
      encapsulationPublicKey: signer.kemKeyPair.publicKey,
    }),
  );
  const other = await createPolicySigner("fixture-user");
  expect(other.identityBundleFingerprint).not.toBe(
    signer.identityBundleFingerprint,
  );
});

test("verifyPrincipalPolicyBundle accepts additive membership without key epoch advance", async () => {
  const signer = await createPolicySigner();
  const bob = await createPolicySigner("user-bob");
  const principalId = "group-additive";
  const principalKeyPair = generateKemSeedAndKeyPair();
  const first = await signInitialPolicyState({
    principalId,
    principalKeyPair,
    signer,
  });
  const second = await signNextPolicyState({
    previous: first,
    principalKeyPair,
    projection: [policyMember(signer, "admin"), policyMember(bob)],
    signer,
  });

  const result = await verifySignedPolicyChain({
    current: second,
    previous: [first.entry],
    expectedReference: policyReferenceOf(second.state),
    localCheckpoint: policyCheckpointOf(first.state),
    signerPublicKeys: [signer],
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.checkpoint).toEqual(policyCheckpointOf(second.state));
  }

  const previousReferenceResult = await verifySignedPolicyChain({
    current: second,
    previous: [first.entry],
    expectedReference: policyReferenceOf(first.state),
    localCheckpoint: policyCheckpointOf(first.state),
    signerPublicKeys: [signer],
  });

  expect(previousReferenceResult.ok).toBe(true);
  if (previousReferenceResult.ok) {
    expect(previousReferenceResult.value.version).toBe(2);
    expect(previousReferenceResult.value.history).toHaveLength(2);
    expect(
      previousReferenceResult.value.projection.some(
        (member) => member.userId === "user-bob",
      ),
    ).toBe(true);
  }
});

test("verifyPrincipalPolicyBundle rejects direct member removal without a new key epoch", async () => {
  const { first, principalKeyPair, signer } = await signGroupWithBob(
    "group-direct-shrink",
  );
  const second = await signNextPolicyState({
    previous: first,
    principalKeyPair,
    members: [{ userId: signer.userId }],
    signer,
  });

  const result = await verifyStep(first, second, signer);

  expectVerificationError(result, "key_epoch_reuse");
});

test("verifyPrincipalPolicyBundle rejects role demotion and same-epoch key changes", async () => {
  const signer = await createPolicySigner();
  const bob = await createPolicySigner("user-bob");
  const principalKeyPair = generateKemSeedAndKeyPair();
  const firstProjection: PrincipalProjectionMember[] = [
    policyMember(signer, "admin"),
    policyMember(bob, "admin"),
  ];
  const demotedProjection: PrincipalProjectionMember[] = [
    policyMember(signer, "admin"),
    policyMember(bob, "member"),
  ];
  const first = await signInitialPolicyState({
    principalId: "group-role-shrink",
    principalKeyPair,
    projection: firstProjection,
    signer,
  });
  const demoted = await signNextPolicyState({
    previous: first,
    principalKeyPair,
    projection: demotedProjection,
    signer,
  });

  const demotionResult = await verifyStep(first, demoted, signer);
  expectVerificationError(demotionResult, "key_epoch_reuse");
  expect(
    getPrincipalPolicyTransitionMismatch({
      current: demoted.entry,
      previous: first.entry,
    }),
  ).toEqual({
    code: "shrink_without_key_rotation",
    message:
      "Principal policy shrink requires a new key epoch and key material",
  });

  const sameEpochKeyChange = await signNextPolicyState({
    previous: first,
    principalKeyPair: generateKemSeedAndKeyPair(),
    projection: firstProjection,
    signer,
  });
  const keyChangeResult = await verifyStep(first, sameEpochKeyChange, signer);
  expectVerificationError(keyChangeResult, "key_epoch_reuse");
});

test("verifyPrincipalPolicyBundle accepts shrink with a rotated key epoch", async () => {
  const { first, signer } = await signGroupWithBob("group-rotated-shrink");
  const second = await signNextPolicyState({
    previous: first,
    principalKeyPair: generateKemSeedAndKeyPair(),
    keyEpoch: 2,
    members: [{ userId: signer.userId }],
    signer,
  });

  const result = await verifyStep(first, second, signer);

  expect(result.ok).toBe(true);
});

test("verifyPrincipalPolicyBundle rejects rollback and equivocation against local checkpoints", async () => {
  const signer = await createPolicySigner();
  const bob = await createPolicySigner("user-bob");
  const principalKeyPair = generateKemSeedAndKeyPair();
  const first = await signInitialPolicyState({
    principalId: "group-checkpoints",
    principalKeyPair,
    signer,
  });
  const second = await signNextPolicyState({
    previous: first,
    principalKeyPair,
    projection: [policyMember(signer, "admin"), policyMember(bob)],
    signer,
  });
  const alternateFirst = await signInitialPolicyState({
    principalId: "group-checkpoints",
    principalKeyPair,
    signedAt: "2026-04-26T12:59:00.000Z",
    signer,
  });

  const rollback = await verifySignedPolicyChain({
    current: first,
    localCheckpoint: policyCheckpointOf(second.state),
    signerPublicKeys: [signer],
  });
  expectVerificationError(rollback, "rollback");

  const equivocation = await verifySignedPolicyChain({
    current: alternateFirst,
    localCheckpoint: policyCheckpointOf(first.state),
    signerPublicKeys: [signer],
  });
  expectVerificationError(equivocation, "equivocation");
});

test("verifyPrincipalPolicyBundle fails closed when signer keys are unavailable", async () => {
  const signer = await createPolicySigner();
  const state = await signInitialPolicyState({
    principalId: "group-missing-signer",
    signer,
  });

  const result = await verifySignedPolicyChain({
    current: state,
    signerPublicKeys: [],
  });

  expectVerificationError(result, "missing_dependency");
});

test("verifyPrincipalPolicyBundle rejects membership roots that do not match the projection", async () => {
  const signer = await createPolicySigner();
  const state = await signInitialPolicyState({
    principalId: "group-membership-root-mismatch",
    members: [{ userId: signer.userId }],
    projection: [
      policyMember(signer, "admin"),
      policyMember(
        await createPolicySigner("user-hidden-from-membership-root"),
      ),
    ],
    signer,
  });

  const result = await verifySignedPolicyChain({
    current: state,
    signerPublicKeys: [signer],
  });

  expectVerificationError(result, "hash_mismatch");
});

test("verifyPrincipalPolicyBundle rejects an omitted or altered signed grant", async () => {
  const signer = await createPolicySigner();
  const state = await signInitialPolicyState({
    grants: [{ accessLevel: "admin", containerId: "container-root" }],
    principalId: "group-grant-commitment",
    signer,
  });
  const bundle = createBundle({ current: state });

  const omitted = await verifyPrincipalPolicyBundle({
    bundle: { ...bundle, currentGrants: [] },
    signerPublicKeys: [signer],
  });
  expectVerificationError(omitted, "hash_mismatch");

  const altered = await verifyPrincipalPolicyBundle({
    bundle: {
      ...bundle,
      currentGrants: [{ accessLevel: "read", containerId: "container-root" }],
    },
    signerPublicKeys: [signer],
  });
  expectVerificationError(altered, "hash_mismatch");
});

test("verifyPrincipalPolicySnapshot authenticates public policy history without key material", async () => {
  const signer = await createPolicySigner();
  const state = await signInitialPolicyState({
    principalId: "group-public-snapshot",
    signer,
  });
  const bundle = createBundle({ current: state });
  const snapshot = {
    currentGrants: bundle.currentGrants,
    currentProjection: bundle.currentProjection,
    currentState: bundle.currentState,
    previousStates: bundle.previousStates,
  };

  const verified = await verifyPrincipalPolicySnapshot({
    signerPublicKeys: [signer],
    snapshot,
  });
  expect(verified.ok).toBe(true);

  const tampered = await verifyPrincipalPolicySnapshot({
    signerPublicKeys: [signer],
    snapshot: { ...snapshot, currentProjection: [] },
  });
  expectVerificationError(tampered, "hash_mismatch");
});
