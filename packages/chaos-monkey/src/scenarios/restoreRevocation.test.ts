import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { removeDevice } from "@tearleads/bob-and-alice/harness/deviceRemoval";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { readServedKeyEpoch } from "@tearleads/bob-and-alice/harness/servedFolder";
import { until } from "@tearleads/bob-and-alice/harness/until";
import {
  type Folder,
  type SharedDocument,
  type User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const STALE_MANIFEST = "access manifest is older than the local checkpoint";
const CONFLICTING_MANIFEST =
  "access manifest conflicts with the local checkpoint";
const STALE_PRINCIPAL =
  "Requested principal history predates the local checkpoint";
const CONFLICTING_PRINCIPAL_STATE =
  "principal policy state conflicts with the local checkpoint";
const CONFLICTING_PRINCIPAL_HISTORY =
  "principal history conflicts with the local checkpoint";

async function undoByRestore(action: () => Promise<void>): Promise<void> {
  const backup = await snapshotDatabase();
  await action();
  await restoreDatabase(backup);
}

async function reapplyFromFreshInstall(input: {
  readonly alice: User;
  readonly bobDevice: Device;
  readonly current: World;
  readonly document: SharedDocument;
  readonly folder: Folder;
  readonly reapply: (fresh: Device) => Promise<void>;
  readonly writtenText: string;
}): Promise<Device> {
  const { alice, bobDevice, current, document, folder, reapply, writtenText } =
    input;
  const laptop = await current.newDevice(alice);
  await reapply(laptop);
  await current.editDocument(alice, document, writtenText, laptop);
  const bobTree = await bobDevice.tree();
  await until(
    () => bobTree.refresh(),
    "Bob's tree refresh after re-applied removal",
  );
  expect(
    bobTree.getSnapshot().nodes.some((node) => node.id === folder.id),
  ).toBe(false);
  expect(await readText(bobDevice, current.documentRef(document))).toBe(
    "seed\n",
  );
  return laptop;
}

// Gap (#3625): a restore that undoes a revocation looks like a rollback to
// the device that revoked. Its checkpoint is newer than anything the API
// holds, so it records a rollback incident and refuses to write the folder or
// to revoke again. An honest restore bricks that device for the folder.
test("gap (#3625): a restore that undoes a revocation strands the revoking device", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(current);
  await undoByRestore(() => current.revoke(alice, folder, bob));

  await expect(
    current.editDocument(alice, document, "seed\nafter restore\n"),
  ).rejects.toThrow(STALE_MANIFEST);
  await expect(current.revoke(alice, folder, bob)).rejects.toThrow(
    STALE_MANIFEST,
  );
  expect(incidentCodes(aliceDevice)).toEqual(
    expect.arrayContaining([
      "rollback document.sync",
      "rollback principal.grant.revoke",
    ]),
  );
}, 120_000);

// Gap (#3625): nobody has to revoke anything for that. After a user removes one
// of their devices, the next edit of anybody gives the folder a new key. Each
// device that has seen that key refuses a server that lost it, writer or not.
test("gap (#3625): a restore that undoes the folder key after a device removal strands all who saw it", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, document, aliceDevice, bobDevice } = await sharedFolder(
    current,
    { persistentBob: true },
  );
  const phone = await current.newDevice(bob, { persistent: true });
  await phone.idle();
  await removeDevice(current, bob, phone, bobDevice);
  const ref = current.documentRef(document);
  await undoByRestore(async () => {
    await current.editDocument(alice, document, "seed\nlost\n");
    expect(await readText(bobDevice, ref)).toBe("seed\nlost\n");
  });

  await expect(
    current.editDocument(alice, document, "seed\nafter restore\n"),
  ).rejects.toThrow(STALE_MANIFEST);
  expect(incidentCodes(aliceDevice)).toContain("rollback document.sync");

  const laptop = await current.newDevice(alice);
  await current.editDocument(alice, document, "seed\nfrom laptop\n", laptop);
  expect(await readText(bobDevice, ref)).toBe("seed\nlost\n");
  // By now the folder has another key of the same epoch.
  expect(incidentCodes(bobDevice)).toContain("equivocation document.sync");
  const bobLaptop = await current.newDevice(bob);
  expect(await readText(bobLaptop, ref)).toBe("seed\nfrom laptop\n");
}, 120_000);

// Gap (#3625): every device that never saw the revocation trusts the
// restored grant. A fresh install of the revoking user writes, the revoked
// reader reads it, and no device records an incident.
test("gap (#3625): a restore that undoes a revocation discloses new writes to the revoked reader", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, folder, document, bobDevice } =
    await sharedFolder(current);
  await undoByRestore(() => current.revoke(alice, folder, bob));

  const laptop = await current.newDevice(alice);
  await current.editDocument(alice, document, "seed\nafter restore\n", laptop);
  expect(await readText(bobDevice, current.documentRef(document))).toBe(
    "seed\nafter restore\n",
  );
  expect(incidentCodes(laptop)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);

// Gap (#3625): the same holds for a group removal, and the removing device
// loses more than the folder: it cannot load its organization's groups.
test("gap (#3625): a restore that undoes a group removal strands the removing device's organization", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, folder, aliceDevice } = await sharedFolder(current);
  const group = await current.createGroup(alice, "Team");
  await current.addToGroup(alice, group, bob);
  await current.shareWithGroup(alice, folder, group, "write");
  await undoByRestore(() => current.removeFromGroup(alice, group, bob));

  await expect(
    aliceDevice.sdk.organizations.loadDirectoryAndGroups(),
  ).rejects.toThrow(STALE_PRINCIPAL);
  await expect(current.removeFromGroup(alice, group, bob)).rejects.toThrow(
    STALE_PRINCIPAL,
  );
  expect(incidentCodes(aliceDevice)).toContain(
    "rollback principal.policy.recover",
  );
}, 120_000);

// A fresh install holds no checkpoint, so it can re-apply a revocation the
// restore undid, and the revoked reader is excluded again. Gap (#3625): the
// re-applied revocation is a different history from the one the original
// device checkpointed, so that device now records equivocation, the signal of
// a server forking history, and stays stranded until its local database is
// purged.
test("gap (#3625): a fresh install re-applies an undone revocation and the original device sees a fork", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(current);
  await undoByRestore(() => current.revoke(alice, folder, bob));

  await reapplyFromFreshInstall({
    alice,
    bobDevice,
    current,
    document,
    folder,
    reapply: (laptop) => current.revoke(alice, folder, bob, laptop),
    writtenText: "seed\nre-revoked\n",
  });
  await expect(
    current.editDocument(alice, document, "seed\nfrom the old device\n"),
  ).rejects.toThrow(CONFLICTING_MANIFEST);
  expect(incidentCodes(aliceDevice)).toContain("equivocation document.sync");
}, 120_000);

// A fresh install holds no principal-policy checkpoint, so it can re-apply a
// group member removal the restore undid, rotating the group-shared folder's
// key and excluding the removed member again. Gap (#3625): the re-applied
// removal forks the group's policy history from the checkpoint the original
// device kept, so that device records equivocation and stays stranded until
// its local database is purged.
test("gap (#3625): a fresh install re-applies an undone group removal and the original device sees a fork", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, aliceDevice, bobDevice } = await sharedFolder(current);
  const groupFolder = await current.createFolder(
    alice,
    current.root(alice),
    "GroupShared",
  );
  const groupDoc = await current.createDocument(alice, groupFolder, "seed\n");
  const group = await current.createGroup(alice, "Team");
  await current.addToGroup(alice, group, bob);
  await current.shareWithGroup(alice, groupFolder, group, "write");
  expect(await readText(bobDevice, current.documentRef(groupDoc))).toBe(
    "seed\n",
  );
  const epochBeforeRestore = await current.keyEpoch(alice, groupFolder);

  await undoByRestore(() => current.removeFromGroup(alice, group, bob));

  const laptop = await reapplyFromFreshInstall({
    alice,
    bobDevice,
    current,
    document: groupDoc,
    folder: groupFolder,
    reapply: (fresh) => current.removeFromGroup(alice, group, bob, fresh),
    writtenText: "seed\nre-removed\n",
  });
  expect(await readServedKeyEpoch(laptop, groupFolder)).toBe(
    epochBeforeRestore + 1,
  );

  // Re-applying the removal forks the group's policy history at the version
  // the original device checkpointed, stranding both folder writes and group
  // mutations on the original device with equivocation incidents.
  await expect(
    current.editDocument(alice, groupDoc, "seed\nfrom the old device\n"),
  ).rejects.toThrow(CONFLICTING_PRINCIPAL_STATE);
  await expect(current.removeFromGroup(alice, group, bob)).rejects.toThrow(
    CONFLICTING_PRINCIPAL_HISTORY,
  );
  expect(incidentCodes(aliceDevice)).toEqual(
    expect.arrayContaining([
      "equivocation document.sync",
      "equivocation principal.policy.recover",
    ]),
  );
}, 120_000);
