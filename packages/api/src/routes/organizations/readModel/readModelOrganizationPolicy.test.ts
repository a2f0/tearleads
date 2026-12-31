import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  isCommitOrganizationGroupPolicyResponse,
  isPrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import {
  loadOrganizationReadModelDelta,
  loadOrganizationReadModelSnapshot,
} from "../../../../test/helpers/organizations/organizationReadModel";
import {
  putOrganizationPolicyCommit,
  signPolicySuccessorBundle,
} from "../../../../test/helpers/principals/policyFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { routeApp } from "../../../routeApp";

test("organization policy transitions publish strict policy-head deltas", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const snapshot = await loadOrganizationReadModelSnapshot(
    actor,
    organizationId,
  );

  const policyResponse = await routeApp.request(
    `/principals/organization/${organizationId}/policy`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
  const currentPolicy = await policyResponse.json();
  invariant(
    isPrincipalPolicyBundleResponse(currentPolicy),
    "expected organization policy bundle",
  );
  expect(snapshot.lanes.organizationPolicy).toEqual({
    organizationId,
    currentState: {
      stateHash: currentPolicy.currentState.stateHash,
      version: currentPolicy.currentState.version,
      keyEpoch: currentPolicy.currentState.keyEpoch,
      keyFingerprint: currentPolicy.currentState.keyFingerprint,
      memberCount: currentPolicy.currentState.memberCount,
    },
  });

  const successor = await signPolicySuccessorBundle({
    actor,
    currentState: currentPolicy.currentState,
    payloadCiphertext: currentPolicy.currentPayload.ciphertext,
    principalId: organizationId,
    principalType: "organization",
    projection: currentPolicy.currentProjection,
    signedAt: "2026-07-17T20:00:00.000Z",
  });

  const putResponse = await putOrganizationPolicyCommit({
    actor,
    organizationId,
    organizationPolicy: successor,
  });
  expect(putResponse.status).toBe(200);
  const storedCommit = await putResponse.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(storedCommit),
    "expected stored organization policy successor",
  );
  const storedSuccessor = storedCommit.organizationPolicy;

  const delta = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    snapshot.nextCursor,
  );
  expect(delta.lanes).toEqual({
    organizationPolicy: {
      organizationId,
      currentState: {
        stateHash: storedSuccessor.head.stateHash,
        version: storedSuccessor.head.version,
        keyEpoch: storedSuccessor.head.keyEpoch,
        keyFingerprint: storedSuccessor.head.keyFingerprint,
        memberCount: currentPolicy.currentProjection.length,
      },
    },
  });

  const replayResponse = await putOrganizationPolicyCommit({
    actor,
    organizationId,
    organizationPolicy: successor,
  });
  expect(replayResponse.status).toBe(200);
  const replayDelta = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    delta.nextCursor,
  );
  expect(replayDelta.lanes).toEqual({});
  expect(replayDelta.nextCursor).toBe(delta.nextCursor);

  const rejectedResponse = await putOrganizationPolicyCommit({
    actor,
    organizationId,
    organizationPolicy: {
      ...successor,
      state: { ...successor.state, signature: "invalid-signature" },
    },
  });
  expect(rejectedResponse.status).toBe(403);
  const rejectedDelta = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    delta.nextCursor,
  );
  expect(rejectedDelta.lanes).toEqual({});
  expect(rejectedDelta.nextCursor).toBe(delta.nextCursor);
}, 10_000);
