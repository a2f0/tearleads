import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { groups } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import {
  putGroupPolicy,
  readCommittedGroupPolicy,
} from "../../../test/helpers/principals/principalPolicy";
import {
  registerAndAuthenticateWithOrganization,
  registeredUser,
} from "../../../test/helpers/registerUser";

test("a direct group admin cannot manage policy without built-in Admins authority", async () => {
  const orgAdmin = createTestUser();
  const organizationId =
    await registerAndAuthenticateWithOrganization(orgAdmin);
  const groupAdmin = await registeredUser();
  await addOrganizationMember({
    actor: orgAdmin,
    member: groupAdmin,
    organizationId,
  });

  const groupId = crypto.randomUUID();
  await db.insert(groups).values({
    id: groupId,
    organizationId,
  });
  const projection = [
    { userId: orgAdmin.userId, role: "admin" as const },
    { userId: groupAdmin.userId, role: "admin" as const },
  ];
  const initial = await signGroupPolicyForActor({
    actor: orgAdmin,
    principalId: groupId,
    projection,
  });
  const initialResponse = await putGroupPolicy({
    actor: orgAdmin,
    organizationId,
    principalId: groupId,
    signedState: initial,
  });
  expect(initialResponse.status).toBe(200);
  const currentState = (await readCommittedGroupPolicy(initialResponse)).head;
  const successor = await signGroupPolicyForActor({
    actor: groupAdmin,
    principalId: groupId,
    version: 2,
    prevStateHash: currentState.stateHash,
    keyEpoch: currentState.keyEpoch,
    projection,
  });

  const response = await putGroupPolicy({
    actor: groupAdmin,
    organizationId,
    principalId: groupId,
    signedState: successor,
  });

  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: "Organization admin required",
  });
}, 10_000);
