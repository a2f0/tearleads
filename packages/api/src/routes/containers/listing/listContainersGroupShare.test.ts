import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { readSingleContainerParentLane } from "../../../../test/helpers/containers/containerParentLaneQuery";
import { seedRootChildManifest } from "../../../../test/helpers/containers/laneFixtures";
import { addUserToAdminGroup } from "../../../../test/helpers/organizations/organizationAdmin";
import { getDefaultOrganizationId } from "../../../../test/helpers/organizations/organizationMembership";
import { registeredUser } from "../../../../test/helpers/registerUser";

async function listLaneContainerIds(input: {
  readonly parentId?: string | null;
  readonly token: string;
  readonly watermark?: { readonly id: string; readonly updatedAt: string };
}) {
  const page = await readSingleContainerParentLane(input);
  return page.items.map((container) => container.id);
}

test("root parent lane surfaces the owner root after an admin-group add", async () => {
  const owner = await registeredUser();
  const peer = await registeredUser();
  const organizationId = await getDefaultOrganizationId(owner.userId);

  // Before joining: peer only sees their own root container.
  expect(await listLaneContainerIds({ token: peer.token })).not.toContain(
    owner.rootContainerId,
  );

  await addUserToAdminGroup({
    actor: owner,
    member: peer,
    organizationId,
  });

  // After joining the admin group, the owner's root container (granted to the
  // admin group at registration) should be reachable for the peer.
  expect(await listLaneContainerIds({ token: peer.token })).toContain(
    owner.rootContainerId,
  );
});

test("root parent lane resume sees admin-group rematerialization", async () => {
  const owner = await registeredUser();
  const peer = await registeredUser();
  const organizationId = await getDefaultOrganizationId(owner.userId);

  // A warm-cache peer keeps a root-lane watermark from a prior sync. The
  // compound Admins rotation must advance the owner root container beyond it.
  const [ownerRootRow] = await db
    .select({ updatedAt: containers.updatedAt })
    .from(containers)
    .where(eq(containers.id, owner.rootContainerId))
    .limit(1);
  invariant(ownerRootRow, "expected owner root container row");
  const staleWatermarkUpdatedAt = new Date(
    new Date(ownerRootRow.updatedAt).getTime() + 1,
  ).toISOString();

  await addUserToAdminGroup({
    actor: owner,
    member: peer,
    organizationId,
  });

  // Without a watermark, the peer sees the shared root (proven above).
  expect(await listLaneContainerIds({ token: peer.token })).toContain(
    owner.rootContainerId,
  );

  // Resuming from the stale watermark returns the rematerialized root, so the
  // peer does not need another user's later write to discover the grant.
  expect(
    await listLaneContainerIds({
      token: peer.token,
      watermark: {
        id: crypto.randomUUID(),
        updatedAt: staleWatermarkUpdatedAt,
      },
    }),
  ).toContain(owner.rootContainerId);
});

// The child lane authorizes its parent through every grant subject of the
// caller, so a group grant on an ancestor is enough (#2415's grant_subjects).
test("a child lane opens to a member whose only grant is through a group", async () => {
  const owner = await registeredUser();
  const peer = await registeredUser();
  const { childContainerId, organizationId } = await seedRootChildManifest({
    owner,
  });

  expect(
    await listLaneContainerIds({
      parentId: owner.rootContainerId,
      token: peer.token,
    }),
  ).toEqual([]);

  await addUserToAdminGroup({ actor: owner, member: peer, organizationId });

  expect(
    await listLaneContainerIds({
      parentId: owner.rootContainerId,
      token: peer.token,
    }),
  ).toContain(childContainerId);
});
