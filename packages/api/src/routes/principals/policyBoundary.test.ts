import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { prepareOrganizationPolicyAdvance } from "../../../test/helpers/organizations/organizationPolicyOutcome";
import { submitPolicyCommitRequest } from "../../../test/helpers/principals/compoundPolicyFixtures";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

test("a policy write with an unsafe integer version is rejected", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const principalId = crypto.randomUUID();
  const signed = await signGroupPolicyForActor({
    actor,
    groupName: "Nonexistent test group",
    principalId,
  });
  const organizationPolicy = (
    await prepareOrganizationPolicyAdvance(actor, organizationId)
  ).body;

  const response = await submitPolicyCommitRequest({
    token: actor.token,
    organizationId,
    groupId: principalId,
    body: {
      groupPolicy: {
        state: {
          ...signed.state,
          version: Number.MAX_SAFE_INTEGER + 1,
        },
        encryptedPayload: signed.encryptedPayload,
        projection: signed.projection,
        memberEnvelopes: signed.memberEnvelopes,
        grants: signed.grants,
      },
      organizationPolicy,
    },
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("Invalid"),
  });
}, 30_000);
