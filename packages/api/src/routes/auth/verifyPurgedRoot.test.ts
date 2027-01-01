import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { requestAndVerifyChallenge } from "../../../test/helpers/auth/sessionAuthFixtures";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import { purgeOrganization } from "../../../test/helpers/organizations/purgedOrganizationRecovery";
import { registerUser } from "../../../test/helpers/registerUser";

test("auth verify acknowledges a null root after organization data is purged", async () => {
  const user = createTestUser();
  await registerUser(user);
  const organizationId = await getDefaultOrganizationId(user.userId);
  await purgeOrganization(organizationId);
  const response = await requestAndVerifyChallenge({
    fingerprint: user.fingerprint,
    signingPrivateKey: user.signing.signingPrivateKey,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    authenticated: true,
    organizationId,
    rootContainerId: null,
    userId: user.userId,
  });
});
