import { afterEach, expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { startTrial } from "../../harness/startTrial";
import { type User, World } from "../../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function deviceOf(user: User) {
  const [device] = user.devices;
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

// Removing somebody from Admins renews the key of the root folder. The folders below
// hang on the older key until somebody renews them too, and the one who removed her
// must be able to go on writing there. She is also the only admin that Members ever
// had, and must be able to leave that group all the same.
test("an admin removes the founder from Admins, then from Members, and goes on writing", async () => {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const founding = deviceOf(alice);
  // The server never lets the owner of a personal organization leave Admins.
  const second = await founding.sdk.session.createOrganization({
    organizationProfileName: "Second",
  });
  if (!second) throw founding.failure("could not found the organization");
  founding.enterOrganization(second.organizationId);
  await startTrial(founding);
  await founding.idle();
  const root = { id: second.containerId, name: "Second" };
  current.model.addContainer({
    containerId: root.id,
    owner: alice.userId,
    parentId: null,
  });
  await current.addToOrganization(alice, bob);
  const directory = await founding.sdk.organizations.loadDirectoryAndGroups();
  const found = directory?.groups.find(
    ({ isBuiltin, name }) => isBuiltin && name === "Admins",
  );
  if (!directory || !found) throw founding.failure("has no Admins group");
  const admins = { id: found.groupId, name: "Admins" };
  const members = { id: directory.memberGroupId, name: "Members" };
  current.model.addGroup(admins.id, [alice.userId]);
  current.model.addGroup(members.id, [alice.userId, bob.userId]);
  const shared = await current.createFolder(alice, root, "Shared");
  await current.shareWithGroup(alice, shared, members, "write");
  const hidden = await current.createFolder(alice, root, "Admins only");

  await current.addToGroup(alice, admins, bob);
  const device = deviceOf(bob);
  for (const { id } of [shared, hidden]) await device.holdFolder(id);
  const early = await current.createDocument(bob, shared, "before");

  await current.removeFromGroup(bob, admins, alice);
  const forMembers = await current.createDocument(bob, shared, "for Members");
  const forAdmins = await current.createDocument(bob, hidden, "for Admins");

  // She is still in Members, and no longer in Admins.
  const fresh = await current.newDevice(alice);
  fresh.enterOrganization(second.organizationId);
  for (const reader of [founding, fresh]) {
    const read = (document: typeof early) =>
      readText(reader, current.documentRef(document));
    expect(await read(early)).toBe("before");
    expect(await read(forMembers)).toBe("for Members");
    expect(await read(forAdmins)).toBeNull();
  }

  const keyEpoch = await current.keyEpoch(bob, shared);
  await current.removeFromGroup(bob, members, alice);
  const afterwards = await current.createDocument(bob, shared, "she is gone");
  // The folder has a new key, so she is kept out by more than the server's refusal.
  expect(await current.keyEpoch(bob, shared)).toBeGreaterThan(keyEpoch);
  const now = await device.sdk.organizations.loadDirectoryAndGroups();
  const active = now?.directory.users.filter(
    ({ status }) => status === "active",
  );
  expect(active?.map(({ userId }) => userId)).toEqual([bob.userId]);

  const ref = current.documentRef(afterwards);
  expect(await readText(device, ref)).toBe("she is gone");
  for (const reader of [founding, fresh]) {
    expect(await readText(reader, ref)).toBeNull();
  }
  expectNoSecurityIncidents(current);
}, 240_000);
