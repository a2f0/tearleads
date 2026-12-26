import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import { sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Gap (#3625): discovery positions come from a counter the restore rewinds.
// A reader that listed documents after the backup point holds a cursor past
// the restored counter, so documents published at positions it already
// passed never reach it, even after a restart. A fresh install lists them.
// Three lost documents rewind the counter further than one creation advances
// it, however many times that creation retries.
test("gap (#3625): a restore rewinds discovery past an existing reader's cursor", async () => {
  world = await World.create();
  const { alice, bob, folder, bobDevice } = await sharedFolder(world, {
    persistentBob: true,
  });
  const backup = await snapshotDatabase();
  for (const text of ["lost 1\n", "lost 2\n", "lost 3\n"]) {
    const lost = await world.createDocument(alice, folder, text);
    expect(await readText(bobDevice, world.documentRef(lost))).toBe(text);
  }
  await restoreDatabase(backup);

  const hidden = await world.createDocument(alice, folder, "after restore\n");
  expect(await readText(bobDevice, world.documentRef(hidden))).toBeNull();
  const restarted = await world.restartDevice(bob);
  expect(await readText(restarted, world.documentRef(hidden))).toBeNull();
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(hidden))).toBe(
    "after restore\n",
  );
}, 120_000);

// Gap (#3625): a document created after the backup point is gone from the
// API. Its creator still holds it, but treats the API's answer as a deletion
// without a signed purge proof and cannot write it back.
test("gap (#3625): a document created after the backup point cannot be written back", async () => {
  world = await World.create();
  const { alice, bob, folder, aliceDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  const lost = await world.createDocument(alice, folder, "lost\n");
  await restoreDatabase(backup);

  await expect(
    world.editDocument(alice, lost, "lost\nedited\n"),
  ).rejects.toThrow(
    "Remote document deletion is missing its signed purge proof",
  );
  expect(await readText(aliceDevice, world.documentRef(lost))).toBe(
    "lost\nedited\n",
  );
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(lost))).toBeNull();
}, 120_000);
