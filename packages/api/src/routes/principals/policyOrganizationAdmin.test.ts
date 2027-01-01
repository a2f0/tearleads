import { expect, test } from "bun:test";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import {
  putGroupPolicy,
  readCommittedGroupPolicy,
} from "../../../test/helpers/principals/principalPolicy";
import {
  expectJsonErrorResponse,
  setupOrgAdminAndMemberWithGroup,
} from "../../../test/helpers/principals/principalRouteFixtures";

test("a direct group admin cannot manage policy without built-in Admins authority", async () => {
  const { groupAdmin, groupId, orgAdmin, organizationId } =
    await setupOrgAdminAndMemberWithGroup();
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

  await expectJsonErrorResponse(response, 403, "Organization admin required");
}, 10_000);
