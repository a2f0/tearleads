import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import {
  openAsHeld,
  readFolderName,
  readText,
} from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { type SharedDocument, World } from "../../harness/world";

keepPersistentDeviceBacking("restarts devices over restored backups");

// A backup is a file that anybody can have written, so a restore takes over no
// group, member or key that the file calls verified. The device asks the server for
// them again. Until then it still has to open and keep everything that it holds.

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const DIARY = "Bob's diary.";
const PLAN = "Alice's plan.";
const OFFLINE = " Written offline.";

/** Bob has a note of his own, and reaches another one through a group. */
async function bobInATeam() {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const own = await current.createFolder(bob, current.root(bob), "Diary");
  const diary = await current.createDocument(bob, own, DIARY);
  await current.addToOrganization(alice, bob);
  const team = await current.createGroup(alice, "Team");
  await current.addToGroup(alice, team, bob);
  const plans = await current.createFolder(alice, current.root(alice), "Plans");
  const plan = await current.createDocument(alice, plans, PLAN);
  await current.shareWithGroup(alice, plans, team, "write");
  const laptop = await current.restartDevice(bob);
  expect(await readText(laptop, current.documentRef(plan))).toBe(PLAN);
  expect(await readText(laptop, current.documentRef(diary))).toBe(DIARY);
  return { alice, bob, current, diary, laptop, own, plan, plans, team };
}

/** Adds to the note as the device holds it. There is no server to ask. */
async function addOffline(
  device: Device,
  document: SharedDocument,
  held: string,
): Promise<void> {
  const store = await openAsHeld(device, document);
  expect(store.getSnapshot().text).toBe(held);
  await store.setText(held + OFFLINE);
}

test("a restored device opens and edits its notes offline, and one start brings its groups back", async () => {
  const setup = await bobInATeam();
  const { alice, bob, current, diary, own, plan, plans, team } = setup;
  const keysBefore = [
    await current.keyEpoch(alice, plans),
    await current.keyEpoch(bob, own),
  ];
  const backup = await setup.laptop.exportBackup();

  const unplugged = await current.reloadDevice(bob, setup.laptop, false);
  await unplugged.restoreBackup(backup);
  const offline = await current.reloadDevice(bob, unplugged, false);
  await addOffline(offline, diary, DIARY);
  await addOffline(offline, plan, PLAN);

  const online = await current.restartDevice(bob, offline);
  expect(await readFolderName(online, plans.id)).toBe("Plans");
  const phone = await current.newDevice(bob);
  for (const [device, note, text] of [
    [online, diary, DIARY],
    [online, plan, PLAN],
    [phone, diary, DIARY],
    [phone, plan, PLAN],
    [alice.devices[0], plan, PLAN],
  ] as const) {
    if (!device) throw new Error("alice has no device");
    const ref = current.documentRef(note);
    expect([device.label, await readText(device, ref)]).toEqual([
      device.label,
      text + OFFLINE,
    ]);
  }
  const members = await online.sdk.organizations.loadGroupMembers(team.id);
  expect(members?.members.map(({ userId }) => userId)).toContain(bob.userId);

  const keysAfter = [
    await current.keyEpoch(alice, plans),
    await current.keyEpoch(bob, own),
  ];
  expect(keysAfter).toEqual(keysBefore);
  expectNoSecurityIncidents(current);
}, 300_000);

/** Where `device` shows the note and the two folders, by name. */
async function shownPlaces(device: Device, document: SharedDocument) {
  const { nodes } = (await device.tree()).getSnapshot();
  const nameOf = (id: string | null | undefined) =>
    nodes.find((node) => node.id === id)?.name;
  const localId = await device.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  const rows = (await device.sdk.documents.list())?.rows ?? [];
  return {
    folders: Object.fromEntries(
      nodes
        .filter(({ name }) => ["Diary", "Journal", "Travel"].includes(name))
        .map(({ name, parentId }) => [name, nameOf(parentId)]),
    ),
    note: nameOf(rows.find(({ id }) => id === localId)?.containerId),
  };
}

// The marks of the file say that this device knows everything up to now. The server
// would send no place that the file has wrong.
test("the first sync after a restore shows folders and notes where the server has them", async () => {
  const setup = await bobInATeam();
  const { bob, current, diary, own } = setup;
  const travel = await current.createFolder(bob, current.root(bob), "Travel");
  await (await setup.laptop.tree()).refresh();
  await setup.laptop.idle();
  const author = await current.reloadDevice(bob, setup.laptop, false);
  const { sql } = author.storage;
  sql.run("UPDATE containers SET parent_id = ? WHERE id = ?", [
    own.id,
    travel.id,
  ]);
  for (const table of ["document_projection", "document_container_projection"])
    sql.run(`UPDATE ${table} SET container_id = ? WHERE document_id = ?`, [
      travel.id,
      diary.documentId,
    ]);
  sql.run(
    "UPDATE organization_read_model_directory_users SET status = 'disabled'",
  );
  const backup = await author.exportBackup();

  const phone = await current.newDevice(bob);
  await phone.holdFolder(own.id);
  // Wait for the initial metadata pull before renaming: renaming an unhydrated
  // folder writes at Lamport 0 and can lose LWW tie-breaking to "Diary".
  await until(
    async () => (await readFolderName(phone, own.id)) === "Diary",
    "phone to read Diary's initial name",
  );
  await (await phone.tree()).renameContainer(own.id, "Journal");
  await phone.idle();

  await author.restoreBackup(backup);
  const offline = await current.reloadDevice(bob, author, false);
  expect(await shownPlaces(offline, diary)).toEqual({
    folders: { Diary: "/", Travel: "Diary" },
    note: "Travel",
  });
  const online = await current.restartDevice(bob, offline);
  // The first listing starts a moment after the sign-in.
  const shown = async () => shownPlaces(online, diary);
  await until(async () => (await shown()).note === "Journal", "the first sync");
  await online.idle();
  expect(await shown()).toEqual({
    folders: { Journal: "/", Travel: "/" },
    note: "Journal",
  });
  const directory = await online.sdk.organizations.loadDirectoryAndGroups();
  const users = directory?.directory.users.map(({ status }) => status);
  expect(users).toEqual(["active", "active"]);
  expectNoSecurityIncidents(current);
}, 300_000);
