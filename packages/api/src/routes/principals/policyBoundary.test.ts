import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import { createSignedPrincipalState } from "../../../test/helpers/principalPolicy";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

test("a policy write with an unsafe integer version is rejected", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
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

  const organizationId = crypto.randomUUID();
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
        organizationPolicy: {
          state: signed.state,
          encryptedPayload: signed.encryptedPayload,
          projection: signed.projection,
          memberEnvelopes: signed.memberEnvelopes,
          grants: signed.grants,
        },
      }),
    },
  );

  expect(response.status).toBe(400);
}, 30_000);
