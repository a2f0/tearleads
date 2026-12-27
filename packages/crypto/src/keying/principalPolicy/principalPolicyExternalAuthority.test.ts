import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import {
  externalAuthorityFromVerified,
  policyCheckpointOf,
  policyReferenceOf,
  signInitialPolicyState,
  signNextPolicyState,
  verifySignedPolicyChain,
} from "./principalPolicyScenario.testFixtures";
import {
  createPolicySigner,
  expectVerificationError,
  policyMember,
} from "./principalPolicyTestFixtures";

test("verifyPrincipalPolicyBundle accepts external admin signers for successors and empty initial policies", async () => {
  const principalAdmin = await createPolicySigner("principal-admin");
  const externalAdmin = await createPolicySigner("org-admin");
  const adminPolicy = await signInitialPolicyState({
    principalId: "admins-group",
    signer: externalAdmin,
  });
  const adminHead = policyReferenceOf(adminPolicy.state);
  const externalAuthority = {
    currentHead: adminHead,
    states: [{ head: adminHead, projection: adminPolicy.entry.projection }],
  };
  const principalKeyPair = generateKemSeedAndKeyPair();
  const first = await signInitialPolicyState({
    principalId: "group-external-admin",
    principalKeyPair,
    signer: principalAdmin,
  });
  const second = await signNextPolicyState({
    previous: first,
    principalKeyPair,
    projection: [
      ...first.entry.projection,
      policyMember(externalAdmin, "member"),
    ],
    externalAuthority: adminHead,
    signer: externalAdmin,
  });

  const successorResult = await verifySignedPolicyChain({
    current: second,
    previous: [first.entry],
    externalAuthority,
    localCheckpoint: policyCheckpointOf(first.state),
    signerPublicKeys: [principalAdmin, externalAdmin],
  });

  expect(successorResult.ok).toBe(true);

  const emptyInitial = await signInitialPolicyState({
    principalId: "group-empty-external-initial",
    projection: [],
    externalAuthority: adminHead,
    signer: externalAdmin,
  });
  const emptyInitialResult = await verifySignedPolicyChain({
    current: emptyInitial,
    externalAuthority,
    signerPublicKeys: [externalAdmin],
  });

  expect(emptyInitialResult.ok).toBe(true);

  const invalidInitial = await signInitialPolicyState({
    principalId: "group-external-initial",
    projection: [policyMember(principalAdmin, "admin")],
    externalAuthority: adminHead,
    signer: externalAdmin,
  });
  const initialResult = await verifySignedPolicyChain({
    current: invalidInitial,
    externalAuthority,
    signerPublicKeys: [principalAdmin, externalAdmin],
  });

  expectVerificationError(initialResult, "unauthorized");
});

test("historical admin authority permits writes until a newer citation is observed", async () => {
  const removedAdmin = await createPolicySigner("removed-admin");
  const replacementAdmin = await createPolicySigner("replacement-admin");
  const childAdmin = await createPolicySigner("child-admin");
  const adminV1 = await signInitialPolicyState({
    principalId: "admins-removal",
    signer: removedAdmin,
  });
  const adminV2 = await signNextPolicyState({
    previous: adminV1,
    keyEpoch: 2,
    projection: [policyMember(replacementAdmin, "admin")],
    signer: removedAdmin,
  });
  const adminV1Head = policyReferenceOf(adminV1.state);
  const adminV2Head = policyReferenceOf(adminV2.state);
  const verifiedAdmins = await verifySignedPolicyChain({
    current: adminV2,
    previous: [adminV1.entry],
    signerPublicKeys: [removedAdmin, replacementAdmin],
  });
  if (!verifiedAdmins.ok) {
    throw verifiedAdmins.error;
  }
  expect(verifiedAdmins.ok).toBe(true);
  const externalAuthority = externalAuthorityFromVerified(
    verifiedAdmins.value,
    adminV2.state,
  );
  const childV1 = await signInitialPolicyState({
    principalId: "externally-managed-child",
    signer: childAdmin,
  });
  const childV2 = await signNextPolicyState({
    previous: childV1,
    keyEpoch: 2,
    projection: childV1.entry.projection,
    externalAuthority: adminV1Head,
    signer: removedAdmin,
  });

  const localCheckpoint = policyCheckpointOf(childV1.state);
  const result = await verifySignedPolicyChain({
    current: childV2,
    previous: [childV1.entry],
    externalAuthority,
    localCheckpoint,
    signerPublicKeys: [childAdmin, removedAdmin],
  });

  // The signatures cannot distinguish an honest delayed write from a removed
  // admin's late forgery citing the same history. Rejecting this shape would
  // also reject honest chains; the API enforces currency at commit instead.
  expect(result.ok).toBe(true);

  const childV3 = await signNextPolicyState({
    previous: childV2,
    keyEpoch: 3,
    projection: childV1.entry.projection,
    externalAuthority: adminV2Head,
    signer: replacementAdmin,
  });
  const allSigners = [childAdmin, removedAdmin, replacementAdmin];
  const advanced = await verifySignedPolicyChain({
    current: childV3,
    previous: [childV1.entry, childV2.entry],
    externalAuthority,
    localCheckpoint,
    signerPublicKeys: allSigners,
  });
  expect(advanced.ok).toBe(true);

  const regressed = await signNextPolicyState({
    previous: childV3,
    keyEpoch: 4,
    projection: childV1.entry.projection,
    externalAuthority: adminV1Head,
    signer: removedAdmin,
  });
  const rollback = await verifySignedPolicyChain({
    current: regressed,
    previous: [childV1.entry, childV2.entry, childV3.entry],
    externalAuthority,
    localCheckpoint,
    signerPublicKeys: allSigners,
  });
  expectVerificationError(rollback, "rollback");
  if (!rollback.ok) {
    expect(rollback.error.message).toContain(
      "principal policy external authority head rolled back",
    );
  }
});
