import { afterEach, expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { type User, World } from "../harness/world";
import {
  createTrash,
  moveDocument,
} from "./creates/createRetryAfterPeerChange.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function register(current: World, name: string, organizationOf: User) {
  const member = await current.register(name);
  await current.addToOrganization(organizationOf, member);
  return member;
}

// Bob reaches one folder through two groups, Readers and Editors, and Carol
// only through Readers. Each removal rotates the folder key, yet a member
// keeps access while any group still grants it, and write access through
// Editors lets Bob edit until that group lets him go.
test("a member keeps access while any of its groups still grants it", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await register(world, "bob", alice);
  const carol = await register(world, "carol", alice);

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "v1 alice");
  const readers = await world.createGroup(alice, "Readers");
  const editors = await world.createGroup(alice, "Editors");
  await world.addToGroup(alice, readers, bob);
  await world.addToGroup(alice, readers, carol);
  await world.addToGroup(alice, editors, bob);
  await world.shareWithGroup(alice, folder, readers, "read");
  await world.shareWithGroup(alice, folder, editors, "write");
  await world.editDocument(bob, document, "v2 bob through Editors");
  await world.editDocument(carol, document, "carol with read access only");
  await world.newDevice(alice);
  await expectAccess(world, document);

  // Editors get the Trash as well, and nothing of what both folders are in.
  const [laptop] = alice.devices;
  const [phone] = bob.devices;
  if (!laptop || !phone) throw new Error("expected their first devices");
  const trash = await createTrash(world, alice, laptop);
  await world.shareWithGroup(alice, trash, editors, "write");
  const old = await world.createDocument(alice, folder, "no longer needed");
  await moveDocument(world, phone, old, folder, trash);
  await expectAccess(world, old);
  const seen = (await phone.tree()).getSnapshot().nodes.map(({ id }) => id);
  expect(seen).toEqual(expect.arrayContaining([folder.id, trash.id]));
  expect(seen).not.toContain(world.root(alice).id);

  const epochs = [await world.keyEpoch(alice, folder)];
  await world.removeFromGroup(alice, readers, bob);
  epochs.push(await world.keyEpoch(alice, folder));
  await world.editDocument(bob, document, "v3 bob still in Editors");
  await world.newDevice(bob);
  await expectAccess(world, document);

  await world.removeFromGroup(alice, editors, bob);
  epochs.push(await world.keyEpoch(alice, folder));
  await world.editDocument(alice, document, "v4 alice after bob left both");
  await world.editDocument(bob, document, "bob after leaving both groups");
  await world.newDevice(bob);
  await world.newDevice(carol);
  await expectAccess(world, document);

  for (let index = 1; index < epochs.length; index += 1) {
    expect(epochs[index]).toBeGreaterThan(epochs[index - 1] ?? Infinity);
  }
  expectNoSecurityIncidents(world);
}, 300_000);

// The names of groups hang on the key of the root folder. A device that comes after that
// key was renewed names a new group, and another one reads the name.
test("a group can be named after a member of the root folder's group left", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const carol = await register(world, "carol", alice);
  const root = world.root(alice);
  const document = await world.createDocument(alice, root, "v1 alice");
  const readers = await world.createGroup(alice, "Readers");
  await world.addToGroup(alice, readers, carol);
  await world.shareWithGroup(alice, root, readers, "read");
  await expectAccess(world, document);

  const before = await world.keyEpoch(alice, root);
  await world.removeFromGroup(alice, readers, carol);
  expect(await world.keyEpoch(alice, root)).toBeGreaterThan(before);
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("expected Alice's first device");
  const fresh = await world.newDevice(alice);
  await fresh.holdFolder(root.id);
  const later = await fresh.sdk.organizations.createGroup("Later");
  await laptop.sdk.organizations.loadDirectoryAndGroups();
  await laptop.idle();
  const listed = await laptop.sdk.organizations.loadDirectoryAndGroups();
  const names = listed?.groups.map(({ groupId, name }) => [groupId, name]);
  expect(names).toContainEqual([later.groupId, "Later"]);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 180_000);
