import { expect, test } from "bun:test";
import { deleteContainerAs } from "../../../test/helpers/containers/containerDelete";
import {
  buildOwnerChildReadGrant,
  createOwnerMemberChildContainer,
} from "../../../test/helpers/organizations/groupRouteFixtures";
import { removeMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { routeApp } from "../../routeApp";

test("a deleted folder direct grant does not block roster removal", async () => {
  const fixture = await createOwnerMemberChildContainer();
  const { childKek, member, organizationId, owner } = fixture;
  const grantBody = await buildOwnerChildReadGrant(fixture);
  const share = await routeApp.request(
    `/containers/${childKek.containerId}/share`,
    {
      body: JSON.stringify(grantBody),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(share.status).toBe(200);
  const attemptRemoveMember = () =>
    removeMemberGroupUser({
      actor: owner,
      memberUserId: member.userId,
      organizationId,
    }).then(
      () => null,
      (error: unknown) => String(error),
    );
  expect(await attemptRemoveMember()).toContain("409");
  const deleted = await deleteContainerAs(childKek.containerId, owner);
  expect(deleted.status).toBe(200);
  expect(await attemptRemoveMember()).toBeNull();
});
