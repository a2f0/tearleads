import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { type User, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Keeps `device`'s organization directory as it is until `restore` runs or the
 * device commits a group change.
 */
function holdDirectory(device: Device): { restore: () => void } {
  let held = true;
  device.transport.overrideResponses(
    (request) => {
      if (request.path.endsWith("/policy-commit")) held = false;
      return held && request.path.includes("/read-model");
    },
    () => new Response("directory held", { status: 503 }),
  );
  return {
    restore: () => {
      held = false;
    },
  };
}

/** Alice's organization with a new user per name, each in her Editors group. */
async function organizationWithEditors(
  current: World,
  names: ReadonlyArray<string>,
) {
  const alice = await current.register("alice");
  const editors = await current.createGroup(alice, "Editors");
  const members: User[] = [];
  for (const name of names) {
    const member = await current.register(name);
    await current.addToOrganization(alice, member);
    await current.addToGroup(alice, editors, member);
    members.push(member);
  }
  return { alice, editors, members };
}

// Two of Alice's devices change one organization. The second has not heard
// what the first did, so it starts from a directory that is out of date.
test("a device with an old directory catches up with a changed group", async () => {
  world = await World.create();
  const { alice, editors, members } = await organizationWithEditors(world, [
    "bob",
    "carol",
  ]);
  const root = world.root(alice);
  const first = await world.createFolder(alice, root, "First");
  const second = await world.createFolder(alice, root, "Second");
  const document = await world.createDocument(alice, second, "for editors");
  const behind = await world.newDevice(alice);
  await world.shareWithGroup(alice, first, editors, "write", behind);

  // It still holds the group's policy from before Carol left, and shares with
  // the group as it now stands.
  const carol = members[1];
  if (!carol) throw new Error("Carol did not register");
  const directory = holdDirectory(behind);
  await world.removeFromGroup(alice, editors, carol);
  directory.restore();
  await world.shareWithGroup(alice, second, editors, "write", behind);

  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a device that has not heard of a new admin removes them from a group", async () => {
  world = await World.create();
  const { alice, editors, members } = await organizationWithEditors(world, [
    "bob",
  ]);
  const bob = members[0];
  if (!bob) throw new Error("Bob did not register");
  const behind = await world.newDevice(alice);
  const known = await behind.sdk.organizations.loadDirectoryAndGroups();
  const admins = known?.groups.find((group) => group.name === "Admins");
  if (!admins) throw new Error("Alice has no Admins group");
  world.model.addGroup(admins.groupId, [alice.userId]);

  // Bob stays an admin, so the directory's key is still wrapped to him.
  holdDirectory(behind);
  await world.addToGroup(alice, { id: admins.groupId, name: "Admins" }, bob);
  await world.removeFromGroup(alice, editors, bob, behind);
  expectNoSecurityIncidents(world);
}, 180_000);

// Whoever leaves keeps the keys from before, so the name may only be sealed with
// the key from after. The person who typed it should not notice.
test("a new group is created while people leave the organization", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const behind = await world.newDevice(alice);
  const known = await behind.sdk.organizations.loadDirectoryAndGroups();
  const id = known?.memberGroupId;
  if (!id) throw new Error("Alice has no Members group");
  world.model.addGroup(id, [alice.userId, bob.userId, carol.userId]);
  await behind.idle();

  // The device still has the folder from before Bob left. It finds that out from the
  // directory and reads the folder again, which Carol has left by then as well.
  await world.removeFromGroup(alice, { id, name: "Members" }, bob);
  await behind.idle();
  const read = behind.transport.hold("before-request", (request) =>
    request.path.endsWith("/containers/writer-projections/query"),
  );
  const created = behind.sdk.organizations.createGroup("Family Care");
  await read.wait({ during: created });
  await world.removeFromGroup(alice, { id, name: "Members" }, carol);
  read.release();

  expect((await created).name).toBe("Family Care");
  expectNoSecurityIncidents(world);
}, 180_000);
