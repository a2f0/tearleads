import { afterEach, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestHeads,
  containers,
  organizationReadModelHeads,
  userDeviceStates,
} from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { commitUserDeviceState } from "../../../test/helpers/api";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizationMember";
import {
  loadOrganizationReadModelDelta as loadDelta,
  loadOrganizationReadModelSnapshot,
} from "../../../test/helpers/organizationReadModel";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import {
  authorDeviceChange,
  commitDeviceChange,
} from "../../../test/helpers/userDeviceChain";
import { createRouteApp } from "../../routeApp";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An administrator's organization with one member, who also has their own. */
async function organizationWithMember() {
  const [admin, member] = [createTestUser(), createTestUser()];
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const ownOrganizationId =
    await registerAndAuthenticateWithOrganization(member);
  await addMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId,
  });
  return { admin, member, organizationId, ownOrganizationId };
}

function removal(user: TestUser) {
  return {
    removeDeviceId: user.device.deviceId,
    signedAt: "2026-04-08T00:00:00.000Z",
  };
}

type DirectoryLane = Awaited<
  ReturnType<typeof loadOrganizationReadModelSnapshot>
>["lanes"]["directory"];

function listedKeyEpoch(
  directory: DirectoryLane | undefined,
  user: TestUser,
): number | undefined {
  const listed = directory?.users.find(({ userId }) => userId === user.userId);
  invariant(listed, "expected the user in the directory lane");
  return listed.userKeyEpoch;
}

test("a member's new key changes the directory of each of their organizations", async () => {
  const { admin, member, organizationId, ownOrganizationId } =
    await organizationWithMember();
  const shared = await loadOrganizationReadModelSnapshot(admin, organizationId);
  const own = await loadOrganizationReadModelSnapshot(
    member,
    ownOrganizationId,
  );
  expect(listedKeyEpoch(shared.lanes.directory, member)).toBe(1);

  await commitDeviceChange(member, removal(member));

  const delta = await loadDelta(admin, organizationId, shared.nextCursor);
  expect(Object.keys(delta.lanes)).toEqual(["directory"]);
  expect(listedKeyEpoch(delta.lanes.directory, member)).toBe(2);
  expect(listedKeyEpoch(delta.lanes.directory, admin)).toBe(1);
  const ownDelta = await loadDelta(member, ownOrganizationId, own.nextCursor);
  expect(listedKeyEpoch(ownDelta.lanes.directory, member)).toBe(2);
});

function createDeviceStateRecorder(member: TestUser) {
  const events: Record<string, unknown>[] = [];
  const app = createRouteApp({
    publish: async (event) => {
      events.push(event);
    },
  });
  const commit = async (
    change: Parameters<typeof authorDeviceChange>[1],
  ): Promise<void> => {
    const { bundle } = await authorDeviceChange(member, change);
    const response = await app.request("/auth/device-state", {
      body: JSON.stringify(bundle),
      headers: {
        Authorization: `Bearer ${member.token}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
    });
    expect(response.status).toBe(200);
  };
  return { commit, events };
}

test("connected members are told of the new key, and not of an added device", async () => {
  const { admin, member, organizationId, ownOrganizationId } =
    await organizationWithMember();
  const before = await loadOrganizationReadModelSnapshot(admin, organizationId);
  const { commit, events } = createDeviceStateRecorder(member);

  await commit({
    add: generateUserDeviceKeys(),
    signedAt: "2026-04-08T00:00:00.000Z",
  });
  expect(events).toEqual([]);
  const unchanged = await loadDelta(admin, organizationId, before.nextCursor);
  expect(unchanged.lanes).toEqual({});

  await commit({ ...removal(member), signedAt: "2026-04-08T00:01:00.000Z" });
  const orgHints = events
    .filter(
      (event) =>
        Reflect.get(event, "type") === "organization_read_model_changed",
    )
    .map((event) => ({
      organizationId: Reflect.get(event, "organizationId"),
      recipientUserIds: Reflect.get(event, "recipientUserIds"),
      type: Reflect.get(event, "type"),
    }));
  const hintFor = (id: string, recipients: readonly TestUser[]) => ({
    organizationId: id,
    recipientUserIds: recipients.map(({ userId }) => userId).sort(),
    type: "organization_read_model_changed",
  });
  expect(orgHints).toHaveLength(2);
  expect(orgHints).toContainEqual(hintFor(organizationId, [admin, member]));
  expect(orgHints).toContainEqual(hintFor(ownOrganizationId, [member]));

  const keyEpochHints = events.filter(
    (event) => Reflect.get(event, "type") === "user_key_epoch_changed",
  );
  expect(keyEpochHints).toHaveLength(1);
  expect(keyEpochHints[0]).toMatchObject({
    keyEpoch: 2,
    recipientUserIds: [admin.userId, member.userId].sort(),
    type: "user_key_epoch_changed",
    userId: member.userId,
  });
  expect(Reflect.get(keyEpochHints[0] ?? {}, "origin")).toMatchObject({
    userId: member.userId,
  });
});

test("user_key_epoch_changed includes live direct-grant container paths and excludes removed org members", async () => {
  const { admin, member, organizationId } = await organizationWithMember();
  const outsider = createTestUser();
  const outsiderOrgId = await registerAndAuthenticateWithOrganization(outsider);
  // Remove member from admin's organization so admin is no longer an org co-member.
  await removeMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId,
  });
  // Seed a live direct user grant for `member` on a child container under outsider's root.
  const [outsiderRoot] = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.organizationId, outsiderOrgId))
    .limit(1);
  invariant(outsiderRoot, "expected outsider root container");
  const childId = crypto.randomUUID();
  const manifestHash = "a".repeat(64);
  const childContainer = {
    depth: 1,
    id: childId,
    organizationId: outsiderOrgId,
    parentId: outsiderRoot.id,
  };
  await Promise.all([
    db.insert(containers).values(childContainer),
    db.insert(accessManifestHeads).values({
      epoch: 1,
      manifestHash,
      objectId: childId,
      objectKind: "container",
      organizationId: outsiderOrgId,
    }),
    db.insert(accessManifestContainerGrantProjection).values({
      accessLevel: "read",
      containerId: childId,
      manifestHash,
      subjectId: member.userId,
      subjectType: "user",
    }),
  ]);

  const { commit, events } = createDeviceStateRecorder(member);
  await commit(removal(member));

  const keyEpochHint = events.find(
    (event) => Reflect.get(event, "type") === "user_key_epoch_changed",
  );
  expect(keyEpochHint).toMatchObject({
    containerIds: [childId],
    containerPaths: { [childId]: [outsiderRoot.id, childId] },
    keyEpoch: 2,
    recipientUserIds: [member.userId],
    type: "user_key_epoch_changed",
    userId: member.userId,
  });
  // Removed organization's admin is NOT in recipientUserIds.
  expect(Reflect.get(keyEpochHint ?? {}, "recipientUserIds")).not.toContain(
    admin.userId,
  );
});

test("a removed member's new key changes nothing in that organization", async () => {
  const { admin, member, organizationId } = await organizationWithMember();
  await removeMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId,
  });
  const before = await loadOrganizationReadModelSnapshot(admin, organizationId);

  await commitDeviceChange(member, removal(member));

  const delta = await loadDelta(admin, organizationId, before.nextCursor);
  expect(delta.nextCursor).toBe(before.nextCursor);
  expect(delta.lanes).toEqual({});
});

test("the device change stands when an organization cannot be told, and a retry tells the rest again", async () => {
  const { member, organizationId, ownOrganizationId } =
    await organizationWithMember();
  // Organizations are told in the order of their ids: the first one fails.
  const [failing, other] = [organizationId, ownOrganizationId].sort();
  invariant(failing && other, "expected two organizations");
  const before = await loadOrganizationReadModelSnapshot(member, other);
  await db
    .delete(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, failing));
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  cleanups.push(() => logged.mockRestore());

  const { bundle } = await authorDeviceChange(member, removal(member));
  expect((await commitUserDeviceState(bundle, member.token)).status).toBe(200);
  expect(logged).toHaveBeenCalledTimes(1);
  const told = await loadDelta(member, other, before.nextCursor);
  expect(listedKeyEpoch(told.lanes.directory, member)).toBe(2);

  expect((await commitUserDeviceState(bundle, member.token)).status).toBe(200);
  const again = await loadDelta(member, other, told.nextCursor);
  expect(listedKeyEpoch(again.lanes.directory, member)).toBe(2);
});

test("a user without a device chain has no key epoch in the directory", async () => {
  const { admin, member, organizationId } = await organizationWithMember();
  await db
    .delete(userDeviceStates)
    .where(eq(userDeviceStates.userId, member.userId));

  const { lanes } = await loadOrganizationReadModelSnapshot(
    admin,
    organizationId,
  );

  expect(listedKeyEpoch(lanes.directory, member)).toBeUndefined();
  expect(listedKeyEpoch(lanes.directory, admin)).toBe(1);
});
