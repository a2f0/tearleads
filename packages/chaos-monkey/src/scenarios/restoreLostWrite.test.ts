import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import { refusalCodes, sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// A restore drops an edit the API had committed. The API refuses the writer's
// next edit for depending on operations it no longer holds, and the writer
// sends them again with it, so every device converges on both edits.
test("a writer sends a restore-lost edit again with its next edit", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  await world.editDocument(alice, document, "seed\nlost\n");
  await restoreDatabase(backup);

  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("seed\n");

  await world.editDocument(alice, document, "seed\nlost\nafter\n");
  expect(refusalCodes(aliceDevice)).toContain(
    "document_sync_dependency_uncommitted",
  );
  await world.newDevice(alice);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);

// Gap (#3625): a restore-lost edit is the writer's alone to send again. A
// restart does not send it, and another writer whose device read it cannot
// write until the original writer edits: the API refuses to let Bob extend
// Alice's operations. If Alice's device is gone, Bob never writes again.
test("gap (#3625): a restore-lost edit blocks other writers until its writer edits again", async () => {
  world = await World.create();
  const { alice, bob, document, bobDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  await world.editDocument(alice, document, "seed\nlost\n");
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nlost\n",
  );
  await restoreDatabase(backup);

  const restarted = await world.restartDevice(alice);
  expect(await readText(restarted, world.documentRef(document))).toBe(
    "seed\nlost\n",
  );
  await restarted.idle();
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("seed\n");

  await expect(
    world.editDocument(bob, document, "seed\nlost\nbob\n", bobDevice),
  ).rejects.toThrow("Document peer is owned by another user");
  expect(refusalCodes(bobDevice)).toContain("document_sync_peer_owned");
  expect(await readText(fresh, world.documentRef(document))).toBe("seed\n");

  // Once Alice edits, her lost edit lands and so does Bob's.
  await world.editDocument(alice, document, "alice\nseed\nlost\n", restarted);
  await bobDevice.idle();
  await readText(bobDevice, world.documentRef(document));
  await bobDevice.idle();
  const merged = await readText(fresh, world.documentRef(document));
  expect(merged).toContain("lost");
  expect(merged).toContain("alice");
  expect(merged).toContain("bob");
}, 120_000);
