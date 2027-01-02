import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { startTrial } from "../../harness/startTrial";
import { type User, World } from "../../harness/world";

let world: World | null = null;
const removedDevices: Device[] = [];
afterEach(() => {
  for (const device of removedDevices.splice(0)) device.dispose();
  world?.dispose();
  world = null;
});

async function enrolledId(device: Device): Promise<string> {
  const sessions = await device.sdk.session.listSessions();
  const id = sessions.find(({ isCurrent }) => isCurrent)?.deviceId;
  if (!id) throw device.failure("is not enrolled");
  return id;
}

// A fresh install takes a root folder only from whoever founded the organization,
// so nothing that happens to the founder later may cost it the folder. Alice
// founds a second organization on her phone, loses the phone, which also renews
// her key, and hands the organization over to Carol. Bob signs in on a fresh
// install each time.
test("a joined organization stays readable on fresh installs after its founder lost a device and handed it over", async () => {
  const running = await World.create();
  world = running;
  const alice = await running.register("alice", { persistent: true });
  const bob = await running.register("bob");
  const carol = await running.register("carol");
  const laptop = await running.restartDevice(alice);
  const phone = await running.restartDevice(
    alice,
    await running.newDevice(alice, { persistent: true }),
  );

  const second = await phone.sdk.session.createOrganization({
    organizationProfileName: "Second",
  });
  if (!second) throw phone.failure("could not create the organization");
  phone.enterOrganization(second.organizationId);
  await startTrial(phone);
  await phone.idle();
  await laptop.sdk.organizations.memberships.refresh();
  laptop.enterOrganization(second.organizationId);
  await running.addToOrganization(alice, bob);
  await running.addToOrganization(alice, carol);

  const root = { id: second.containerId, name: "Second" };
  running.model.addContainer({
    containerId: root.id,
    owner: alice.userId,
    parentId: null,
  });
  const plans = await running.createFolder(alice, root, "Plans");
  const document = await running.createDocument(alice, plans, "v1");
  await running.shareWithUser(alice, plans, bob);
  const ref = running.documentRef(document);
  const onAFreshInstall = async (user: User) => {
    const device = await running.newDevice(user);
    return { device, text: await readText(device, ref) };
  };
  expect((await onAFreshInstall(bob)).text).toBe("v1");

  expect(
    await laptop.sdk.devices.remove(await enrolledId(phone)),
  ).toMatchObject({ status: "removed" });
  removedDevices.push(...alice.devices.splice(alice.devices.indexOf(phone), 1));
  await laptop.idle();
  expect((await onAFreshInstall(bob)).text).toBe("v1");

  const directory = await laptop.sdk.organizations.loadDirectoryAndGroups();
  const admins = directory?.groups.find(
    ({ isBuiltin, name }) => isBuiltin && name === "Admins",
  );
  if (!directory || !admins) throw laptop.failure("has no Admins group");
  const adminsGroup = { id: admins.groupId, name: admins.name };
  running.model.addGroup(admins.groupId, [alice.userId]);
  await running.addToGroup(alice, adminsGroup, carol);
  await running.removeFromGroup(carol, adminsGroup, alice);

  const { device, text } = await onAFreshInstall(bob);
  expect(text).toBe("v1");
  await running.editDocument(bob, document, "v2 after the handover", device);
  // The organization is still of use: what he adds there reaches other installs.
  const note = device.sdk.documents.open({
    containerId: plans.id,
    localId: crypto.randomUUID(),
  });
  await note.setText("new after the handover");
  await device.idle();
  const noteId = note.getSnapshot().documentId;
  if (!noteId) throw device.failure("could not create a note");
  const carolsInstall = await onAFreshInstall(carol);
  expect(carolsInstall.text).toBe("v2 after the handover");
  const noteRef = { containerIds: [plans.id], documentId: noteId };
  for (const reader of [carolsInstall.device, await running.newDevice(bob)]) {
    expect(await readText(reader, noteRef)).toBe("new after the handover");
  }

  // A backup brings what it knows to an install that has seen nothing.
  const backup = await device.exportBackup();
  const restored = await running.newDevice(bob, { persistent: true });
  await restored.restoreBackup(backup);
  const restarted = await running.restartDevice(bob, restored);
  expect(await readText(restarted, ref)).toBe("v2 after the handover");
  expectNoSecurityIncidents(running);
}, 300_000);
