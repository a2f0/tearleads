import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { prepareOrganizationPolicyAdvance } from "../../../test/helpers/organizationPolicyOutcome";
import { createSignedPrincipalState } from "../../../test/helpers/principalPolicy";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

test("a policy write with an unsafe integer version is rejected", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const principalId = crypto.randomUUID();
  const signed = await createSignedPrincipalState({
    groupName: "Nonexistent test group",
    principalType: "group",
    principalId,
    members: [{ userId: actor.userId }],
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
  });
  const organizationPolicy = (
    await prepareOrganizationPolicyAdvance(actor, organizationId)
  ).body;

  const response = await routeApp.request(
    `/organizations/${organizationId}/groups/${principalId}/policy-commit`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${actor.token}`,
      },
      body: JSON.stringify({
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
      }),
    },
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("Invalid"),
  });
}, 30_000);
