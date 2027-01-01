import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { createOrganizationGroupAndAssert } from "../../../test/helpers/organizations/groupRouteFixtures";
import {
  requestGroupPolicy,
  seedGroupPolicy,
} from "../../../test/helpers/principals/policyFixtures";
import { loadOrganizationGroups } from "../../../test/helpers/principals/principalPolicyFixture";
import {
  expectJsonErrorResponse,
  tamperProjectionRoleToMember,
} from "../../../test/helpers/principals/principalRouteFixtures";
import {
  registerAndAuthenticateWithOrganization,
  registeredUser,
} from "../../../test/helpers/registerUser";

test("GET principal policy rejects a database-tampered projection", async () => {
  const actor = await registeredUser();
  const { principalId } = await seedGroupPolicy({ actor });
  expect((await requestGroupPolicy(actor, principalId)).status).toBe(200);

  await tamperProjectionRoleToMember(principalId);

  await expectJsonErrorResponse(
    await requestGroupPolicy(actor, principalId),
    409,
    "Stored principal policy failed integrity verification: principal policy projection root does not match projection",
  );
});

test("GET principal policy rejects a signer key edited after verification", async () => {
  const actor = await registeredUser();
  const { principalId } = await seedGroupPolicy({ actor });
  expect((await requestGroupPolicy(actor, principalId)).status).toBe(200);

  const replacementSigner = createTestUser();
  await db
    .update(users)
    .set({
      signingPublicKey: bytesToBase64(
        replacementSigner.signing.signingPublicKey,
      ),
    })
    .where(eq(users.id, actor.userId));

  await expectJsonErrorResponse(
    await requestGroupPolicy(actor, principalId),
    409,
    "Stored principal policy failed integrity verification: principal policy signer key fingerprint does not match public key",
  );
});

test("GET externally administered policy rejects an edited cached authority", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const { groupId } = await createOrganizationGroupAndAssert({
    actor,
    includeActorAsAdmin: false,
    name: "Externally administered",
    organizationId,
  });
  expect((await requestGroupPolicy(actor, groupId)).status).toBe(200);

  await tamperProjectionRoleToMember(adminGroupId);

  await expectJsonErrorResponse(
    await requestGroupPolicy(actor, groupId),
    409,
    "Stored external admin policy failed integrity verification: principal policy projection root does not match projection",
  );
});
