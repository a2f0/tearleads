import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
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

// Gap (#3625): a restore that undoes a revocation looks like a rollback to
// the device that revoked. Its checkpoint is newer than anything the API
// holds, so it records a rollback incident and refuses to write the folder or
// to revoke again. An honest restore bricks that device for the folder.
test("gap (#3625): a restore that undoes a revocation strands the revoking device", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const backup = await snapshotDatabase();
  await world.revoke(alice, folder, bob);
  await restoreDatabase(backup);

  await expect(
    world.editDocument(alice, document, "seed\nafter restore\n"),
  ).rejects.toThrow(STALE_MANIFEST);
  await expect(world.revoke(alice, folder, bob)).rejects.toThrow(
    STALE_MANIFEST,
  );
  expect(incidentCodes(aliceDevice)).toEqual(
    expect.arrayContaining([
      "rollback document.sync",
      "rollback principal.grant.revoke",
    ]),
  );
}, 120_000);

// Gap (#3625): every device that never saw the revocation trusts the
// restored grant. A fresh install of the revoking user writes, the revoked
// reader reads it, and no device records an incident.
test("gap (#3625): a restore that undoes a revocation discloses new writes to the revoked reader", async () => {
  world = await World.create();
  const { alice, bob, folder, document, bobDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  await world.revoke(alice, folder, bob);
  await restoreDatabase(backup);

  const laptop = await world.newDevice(alice);
  await world.editDocument(alice, document, "seed\nafter restore\n", laptop);
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter restore\n",
  );
  expect(incidentCodes(laptop)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);

// Gap (#3625): the same holds for a group removal, and the removing device
// loses more than the folder: it cannot load its organization's groups.
test("gap (#3625): a restore that undoes a group removal strands the removing device's organization", async () => {
  world = await World.create();
  const { alice, bob, folder, aliceDevice } = await sharedFolder(world);
  const group = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, group, bob);
  await world.shareWithGroup(alice, folder, group, "write");
  const backup = await snapshotDatabase();
  await world.removeFromGroup(alice, group, bob);
  await restoreDatabase(backup);

  await expect(
    aliceDevice.sdk.organizations.loadDirectoryAndGroups(),
  ).rejects.toThrow(STALE_PRINCIPAL);
  await expect(world.removeFromGroup(alice, group, bob)).rejects.toThrow(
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
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const backup = await snapshotDatabase();
  await world.revoke(alice, folder, bob);
  await restoreDatabase(backup);

  const laptop = await world.newDevice(alice);
  await world.revoke(alice, folder, bob, laptop);
  await world.editDocument(alice, document, "seed\nre-revoked\n", laptop);
  expect(await readText(bobDevice, world.documentRef(document))).toBe("seed\n");
  await expect(
    world.editDocument(alice, document, "seed\nfrom the old device\n"),
  ).rejects.toThrow(CONFLICTING_MANIFEST);
  expect(incidentCodes(aliceDevice)).toContain("equivocation document.sync");
}, 120_000);
