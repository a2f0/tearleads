import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createProjectionWithAdminSigner } from "../../../test/helpers/principalState";
import {
  getGroupPolicyBundle,
  seedGroupPolicy,
  signGroupPolicyForActor,
} from "../../../test/helpers/principals/policyFixtures";
import {
  putGroupPolicy,
  readCommittedGroupPolicy,
} from "../../../test/helpers/principals/principalPolicy";
import { registeredUser } from "../../../test/helpers/registerUser";

test("PUT /principals/:principalType/:principalId/policy atomically stores and returns the current bundle", async () => {
  const actor = await registeredUser();
  const {
    head: storedState,
    principalId,
    signedState,
  } = await seedGroupPolicy({ actor });

  expect(storedState.stateHash.length).toBeGreaterThan(0);
  expect(storedState.principalId).toBe(principalId);

  const policyBundle = await getGroupPolicyBundle(actor, principalId);
  expect(policyBundle.currentState.stateHash).toBe(storedState.stateHash);
  expect(policyBundle.currentPayload).toEqual({
    ciphertext: expect.any(String),
  });
  expect(policyBundle.currentProjection).toEqual(signedState.projection);
  expect(policyBundle.currentMemberEnvelopes.principalId).toBe(principalId);
  expect(policyBundle.currentMemberEnvelopes.stateHash).toBe(
    storedState.stateHash,
  );
  expect(policyBundle.currentMemberEnvelopes.epoch).toBe(1);
  expect(policyBundle.currentMemberEnvelopes.envelopes).toEqual(
    signedState.memberEnvelopes,
  );
  expect(policyBundle.previousStates).toEqual([]);
});

test("GET /principals/:principalType/:principalId/policy returns previous states for successor verification", async () => {
  const actor = await registeredUser();
  const principalKem = generateKemSeedAndKeyPair();
  const projection = await createProjectionWithAdminSigner(actor.userId, [
    { userId: actor.userId },
  ]);
  const initial = await seedGroupPolicy({
    actor,
    principalKem,
    projection,
  });

  const successorSignedState = await signGroupPolicyForActor({
    actor,
    principalId: initial.principalId,
    principalKem,
    version: 2,
    prevStateHash: initial.head.stateHash,
    projection,
    signedAt: "2026-04-08T16:01:00.000Z",
  });
  const successorPutResponse = await putGroupPolicy({
    actor,
    organizationId: initial.organizationId,
    principalId: initial.principalId,
    signedState: successorSignedState,
  });

  expect(successorPutResponse.status).toBe(200);
  const successorStoredState = (
    await readCommittedGroupPolicy(successorPutResponse)
  ).head;

  const policyBundle = await getGroupPolicyBundle(actor, initial.principalId);
  expect(policyBundle.currentState.stateHash).toBe(
    successorStoredState.stateHash,
  );
  expect(policyBundle.previousStates).toHaveLength(1);
  expect(policyBundle.previousStates[0]?.state.stateHash).toBe(
    initial.head.stateHash,
  );
  expect(policyBundle.previousStates[0]?.projection).toEqual(projection);
});

test("PUT /principals/:principalType/:principalId/policy stores signed current member wraps", async () => {
  const actor = await registeredUser();
  const {
    head: storedState,
    principalId,
    signedState,
  } = await seedGroupPolicy({ actor });

  const policyBundle = await getGroupPolicyBundle(actor, principalId);
  expect(policyBundle.currentMemberEnvelopes.stateHash).toBe(
    storedState.stateHash,
  );
  expect(policyBundle.currentMemberEnvelopes.envelopes).toEqual(
    signedState.memberEnvelopes,
  );
});
