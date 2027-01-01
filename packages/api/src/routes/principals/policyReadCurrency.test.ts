import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { buildRootRevokeRequest } from "../../../test/helpers/keyingWriterProjectionRevoke";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import {
  getPolicy,
  loadOrganizationGroups,
  registerAndAuthenticateUsers,
  stripOrganizationMembership,
} from "../../../test/helpers/principalPolicyReadFixtures";
import {
  postContainerMutationAs,
  setupOwnerAndReaderWithRecoveredRoot,
  shareRootWithPeer,
} from "../../../test/helpers/principals/principalRouteFixtures";
import {
  grantRootThroughRotatedReadGroup,
  rotateRootGroupMembership,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";

// The read authorization accepts only CURRENT evidence: an active roster
// entry, membership in the principal's current projection, or a grant on the
// container's current head. Each test here removes exactly one of those and
// shows the bundle is refused.

test("a disabled roster entry does not authorize a principal policy read", async () => {
  const owner = createTestUser();
  const member = createTestUser();
  await registerAndAuthenticateUsers(owner, member);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  // A bare roster row, with no projection membership and no grant, so the
  // roster status is the only thing that can authorize the read.
  await db.insert(organizationRosterEntries).values({
    organizationId,
    status: "active",
    userId: member.userId,
  });
  expect((await getPolicy(member, "group", adminGroupId)).status).toBe(200);
  expect((await getPolicy(member, "organization", organizationId)).status).toBe(
    200,
  );

  await db
    .update(organizationRosterEntries)
    .set({ status: "disabled" })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.userId, member.userId),
      ),
    );

  expect((await getPolicy(member, "group", adminGroupId)).status).toBe(403);
  expect((await getPolicy(member, "organization", organizationId)).status).toBe(
    403,
  );
});

test("a user dropped from the group's current projection loses the read", async () => {
  const { organizationId, owner, reader, root } =
    await setupOwnerAndReaderWithRecoveredRoot();
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const { groupId, root: grantedRoot } = await grantRootThroughRotatedReadGroup(
    { actor: owner, reader, root },
  );
  expect((await getPolicy(reader, "group", groupId)).status).toBe(200);
  expect((await getPolicy(reader, "group", adminGroupId)).status).toBe(200);

  // The superseded state still names the reader; only the current one counts.
  // The organization membership the fixture enrolled is stripped afterwards,
  // since the commit re-verifies the Members policy against its projection.
  await rotateRootGroupMembership({
    actor: owner,
    groupId,
    removedMemberUserId: reader.userId,
    root: grantedRoot,
  });
  await stripOrganizationMembership(organizationId, reader.userId);

  expect((await getPolicy(reader, "group", groupId)).status).toBe(403);
  expect((await getPolicy(reader, "group", adminGroupId)).status).toBe(403);
});

test("a grant revoked from the container's current head no longer authorizes", async () => {
  const owner = createTestUser();
  const peer = createTestUser();
  await registerAndAuthenticateUsers(owner, peer);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const { root, shareResponse } = await shareRootWithPeer(owner, peer);
  const shared = await withStoredContainerMutation(await shareResponse.json());
  await stripOrganizationMembership(organizationId, peer.userId);
  expect((await getPolicy(peer, "group", adminGroupId)).status).toBe(200);

  // The old head still grants the peer; the current one does not.
  const revokeResponse = await postContainerMutationAs(
    owner,
    `/containers/${root.kekState.containerId}/revoke`,
    await buildRootRevokeRequest({
      previous: shared.accessManifest,
      previousKekState: root.kekState,
      revokedUser: peer,
      signer: owner,
    }),
  );
  expect(revokeResponse.status, await revokeResponse.clone().text()).toBe(200);

  expect((await getPolicy(peer, "group", adminGroupId)).status).toBe(403);
  expect((await getPolicy(peer, "organization", organizationId)).status).toBe(
    403,
  );
});
