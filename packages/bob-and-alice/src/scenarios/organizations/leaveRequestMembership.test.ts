import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { type User, World } from "../../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function device(user: User): Device {
  const first = user.devices[0];
  if (!first) throw new Error(`${user.name} has no device`);
  return first;
}

async function directoryOf(admin: User) {
  const directory =
    await device(admin).sdk.organizations.loadDirectoryAndGroups();
  if (!directory) throw new Error(`${admin.name} has no directory`);
  return directory;
}

/**
 * The request Alice's app shows. The device checks a request after it read the
 * directory, so this waits for that work and then asks for the stored directory.
 */
async function shownLeaveRequest(admin: User, member: User) {
  await directoryOf(admin);
  return storedLeaveRequest(device(admin), member);
}

async function storedLeaveRequest(actor: Device, member: User) {
  await actor.idle();
  const stored = await actor.sdk.organizations.loadLocalDirectoryAndGroups();
  const user = stored?.directory.users.find(
    (candidate) => candidate.userId === member.userId,
  );
  if (!user) throw new Error(`${member.name} is not in the directory`);
  return user.leaveRequest;
}

async function askToLeave(
  member: User,
  organizationId: string,
  from = device(member),
) {
  const result = await from.sdk.organizations.memberships.setLeaveRequested(
    organizationId,
    true,
  );
  expect(result.status).toBe("updated");
}

async function removeFromMembers(admin: User, member: User) {
  const actor = device(admin);
  const { memberGroupId } = await directoryOf(admin);
  await actor.sdk.organizations.removeUserFromGroup({
    expectedGroupName: "Members",
    groupId: memberGroupId,
    removedUserId: member.userId,
  });
  await actor.idle();
  await actor.sdk.organizations.loadDirectoryAndGroupsAfterMutation();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? Reflect.get(value, key) : undefined;
}

/**
 * Serves `request` as `member`'s open request in every directory from now on. A
 * directory comes with a read, and also with the answer to a change. The result
 * says how many it changed so far.
 */
function serveLeaveRequest(actor: Device, member: User, request: unknown) {
  let served = 0;
  actor.transport.rewriteResponses(
    () => true,
    (body) => {
      for (const model of [body, field(body, "readModel")]) {
        const users = field(field(field(model, "lanes"), "directory"), "users");
        for (const user of Array.isArray(users) ? users : []) {
          if (field(user, "userId") !== member.userId) continue;
          Reflect.set(user, "leaveRequest", request);
          served += 1;
        }
      }
      return body;
    },
  );
  return () => served;
}

async function setupOrg() {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const carol = await current.register("carol");
  for (const member of [bob, carol]) {
    await current.addToOrganization(alice, member);
  }
  return {
    alice,
    bob,
    carol,
    current,
    organizationId: device(alice).organizationId,
  };
}

// Bob asks to leave Alice's organization. Carol's removal rotates the Members
// key without ending Bob's membership, so his request stands: Alice's device
// walks verified Members history back to the head he cited. Alice then
// removes Bob, which clears the request, and later adds him back. A server
// that serves Bob's request again cannot make it look current: the history
// Alice verifies shows his removal after the head it cites.
test("a leave request outlives other removals but not its own membership", async () => {
  const { alice, bob, carol, current, organizationId } = await setupOrg();

  await askToLeave(bob, organizationId);
  const filed = await shownLeaveRequest(alice, bob);
  if (!filed) throw new Error("Alice does not see Bob's request");

  await removeFromMembers(alice, carol);
  expect(await shownLeaveRequest(alice, bob)).toEqual(filed);

  await removeFromMembers(alice, bob);
  await current.addToOrganization(alice, bob);
  const replayedTo = await current.newDevice(alice);
  const replayed = serveLeaveRequest(replayedTo, bob, filed);
  await replayedTo.sdk.organizations.loadDirectoryAndGroups();
  expect(await storedLeaveRequest(replayedTo, bob)).toBeNull();
  expect(replayed()).toBeGreaterThan(0);

  // Once Bob asks again, his new request cites his current membership.
  await askToLeave(bob, organizationId);
  const renewed = await shownLeaveRequest(alice, bob);
  expect(renewed).not.toBeNull();
  expect(renewed?.membersHead.version).toBeGreaterThan(
    filed.membersHead.version,
  );
  expectNoSecurityIncidents(current);
}, 300_000);

// The server makes up a request in Bob's name: one that nobody signed, or one
// that Carol signed for herself. It cites the current Members head, so only the
// signature gives it away. Bob still shows in the directory, and his own request
// still arrives afterwards.
for (const by of ["nobody", "Carol"] as const) {
  test(`a leave request that ${by} signed in Bob's name is not shown`, async () => {
    const { alice, bob, carol, current, organizationId } = await setupOrg();
    await askToLeave(carol, organizationId);
    const signed = await shownLeaveRequest(alice, carol);
    if (!signed) throw new Error("Alice does not see Carol's request");
    const forged =
      by === "Carol"
        ? { ...signed, userId: bob.userId }
        : {
            ...signed,
            signature: Buffer.alloc(
              Buffer.from(signed.signature, "base64").length,
              7,
            ).toString("base64"),
            userId: bob.userId,
          };

    const reader = await current.newDevice(alice);
    const served = serveLeaveRequest(reader, bob, forged);
    await reader.sdk.organizations.loadDirectoryAndGroups();
    expect(await storedLeaveRequest(reader, bob)).toBeNull();
    expect(served()).toBeGreaterThan(0);
    expect(await storedLeaveRequest(reader, carol)).toEqual(signed);

    await askToLeave(bob, organizationId);
    expect(await shownLeaveRequest(alice, bob)).not.toBeNull();
    expectNoSecurityIncidents(current);
  }, 300_000);
}

// Bob's tablet has met nobody: not Alice, who founded the organization, and none
// of its groups. It reads who may sign for the organization before it asks.
test("a new device asks to leave an organization", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const tablet = await world.newDevice(bob);
  await askToLeave(bob, device(alice).organizationId, tablet);
  expect(await shownLeaveRequest(alice, bob)).not.toBeNull();
  expectNoSecurityIncidents(world);
}, 300_000);

// The check needs more than the directory. While the server cannot serve Bob's
// devices, his honest request is not shown, and no result is stored. It appears
// once the server answers again.
test("a leave request that could not be checked is checked again", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  await askToLeave(bob, device(alice).organizationId);

  const reader = await world.newDevice(alice);
  let isDown = true;
  let refused = 0;
  reader.transport.overrideResponses(
    ({ path }) => isDown && path.endsWith(`/auth/device-states/${bob.userId}`),
    () => {
      refused += 1;
      return new Response("Down", { status: 503 });
    },
  );
  await reader.sdk.organizations.loadDirectoryAndGroups();
  expect(await storedLeaveRequest(reader, bob)).toBeNull();
  expect(refused).toBeGreaterThan(0);

  isDown = false;
  await reader.sdk.organizations.loadDirectoryAndGroups();
  expect(await storedLeaveRequest(reader, bob)).not.toBeNull();
  expectNoSecurityIncidents(world);
}, 300_000);
