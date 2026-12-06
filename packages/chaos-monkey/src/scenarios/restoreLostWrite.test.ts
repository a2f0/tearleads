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

// Gap (#3625) discovered by seeded chaos run (seed=7777): when the edit lost
// to a restore also rotated the document's content-key epoch (for example the
// first write after a revocation), the writer's local state is already at the
// new epoch while the restored API only holds the older epoch. The writer's
// next edit hits `409 Document content-key bundle missing`, resends without
// the opening signed content-key bundle, and is refused with `400`, wedging
// the writer on that document.
test("gap (#3625): a restore that drops a content-key-rotating edit wedges the writer", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  await world.revoke(alice, folder, bob);
  const backup = await snapshotDatabase();

  // First write after revocation rotates the document DEK to epoch 2.
  await world.editDocument(alice, document, "seed\nrekeyed lost\n");
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  await restoreDatabase(backup);

  await expect(
    world.editDocument(alice, document, "seed\nrekeyed lost\nafter restore\n"),
  ).rejects.toThrow(
    "Opening a document content-key epoch requires a signed content-key bundle",
  );
  const syncFailures = aliceDevice.transport.history
    .filter(
      (exchange) =>
        exchange.path === `/documents/${document.documentId}/sync` &&
        exchange.status !== undefined &&
        exchange.status >= 400,
    )
    .map((exchange) => exchange.status);
  expect(syncFailures).toEqual(expect.arrayContaining([409, 400]));
  expect(refusalCodes(aliceDevice)).toContain("document_sync_state_stale");
  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\n",
  );
  expect(aliceDevice.incidents).toEqual([]);
}, 120_000);
