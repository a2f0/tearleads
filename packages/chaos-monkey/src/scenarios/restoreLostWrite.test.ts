import { afterEach, expect, test } from "bun:test";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import {
  incidentCodes,
  refusalCodes,
  sharedFolder,
} from "../harness/sharedFolder";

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
  const { alice, bob, document, bobDevice } = await sharedFolder(world, {
    persistentAlice: true,
  });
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

// When the edit lost to a database restore also rotated the document's
// content-key epoch (the first write after a revocation), the writer's next
// edit refreshes its rewound projection, audits the confirmed epoch rewind as
// a non-blocking `rollback` (`document.content_key_rewind`) incident, re-heals
// the stale bundle (`epoch 1 -> 2`), relays the lost operations on
// `document_sync_dependency_uncommitted`, and converges every device.
test("a restore that drops a content-key-rotating edit recovers cleanly and audits the rewind on the writer", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  await world.revoke(alice, folder, bob);
  const backup = await snapshotDatabase();

  // First write after revocation rotates the document DEK to epoch 2.
  await world.editDocument(alice, document, "seed\nrekeyed lost\n");
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  await restoreDatabase(backup);

  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\n",
  );
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  expect(refusalCodes(aliceDevice)).toContain(
    "document_sync_dependency_uncommitted",
  );
  const sync400s = aliceDevice.transport.history.filter(
    (exchange) =>
      exchange.path === `/documents/${document.documentId}/sync` &&
      exchange.status === 400,
  );
  expect(sync400s).toEqual([]);

  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\n",
  );
  await expectAccess(world, document);
  expect(incidentCodes(aliceDevice)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);

// Even when the writer already holds an open document store (cached epoch-2
// writer projection in memory) and edits directly after a restore without a
// preceding read-only pull, the cached non-opening carry `400` triggers a
// single fresh-projection check, records the non-blocking rewind audit
// incident, heals epoch 1 -> 2, relays the lost edit, and converges.
test("an already-open document store recovers from a restore-dropped DEK rotation and audits the rewind", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  await world.revoke(alice, folder, bob);
  const backup = await snapshotDatabase();

  // First write rotates the DEK to epoch 2 and installs the epoch-2 projection
  // on the open DocumentStore.
  const store = await readDocument(aliceDevice, world.documentRef(document));
  if (!store) throw aliceDevice.failure("cannot open document");
  await store.setText("seed\nrekeyed lost\n");
  await aliceDevice.idle();
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  await restoreDatabase(backup);

  // Edit directly on the already-open store (no readDocument / read-only pull).
  await store.setText("seed\nrekeyed lost\ndirect after restore\n");
  await aliceDevice.idle();

  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\ndirect after restore\n",
  );
  expect(refusalCodes(aliceDevice)).toContain(
    "document_sync_dependency_uncommitted",
  );
  expect(incidentCodes(aliceDevice)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);

// A writer restarted after committing epoch 2 still audits the rewind from its
// persisted `content_key_bundle` pin when the DB restores to epoch 1, re-heals
// epoch 1 -> 2 cleanly, updates its pin to its newly committed epoch-2 bundle,
// and converges without tripping a false `key_epoch_reuse` on subsequent pulls.
test("a restarted writer audits a restore-dropped DEK rotation and converges without self-quarantine", async () => {
  world = await World.create();
  const { alice, bob, folder, document } = await sharedFolder(world, {
    persistentAlice: true,
  });
  await world.revoke(alice, folder, bob);
  const backup = await snapshotDatabase();

  await world.editDocument(alice, document, "seed\nrekeyed lost\n");
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  await restoreDatabase(backup);

  const restarted = await world.restartDevice(alice);
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restart\n",
    restarted,
  );
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restart\n",
  );
  // A follow-up edit from freshAlice under the new epoch-2 key must sync back
  // to the restarted writer cleanly (no self-quarantine against its own heal).
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restart\npeer edit\n",
    freshAlice,
  );
  expect(await readText(restarted, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restart\npeer edit\n",
  );
  expect(incidentCodes(restarted)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
}, 120_000);

// If a second device already pulled the restore-dropped epoch-2 edit before
// the restore, its persisted state still pins the dropped epoch-2 content-key
// commitment (`ContentKeyCommitment.tla`). Once the writer re-heals epoch 2
// with a newly minted DEK, that peer refuses updates encrypted under the
// replacement key AND records a typed `key_epoch_reuse`
// (`document.content_key_epoch`) security incident so the user/operator sees
// why the device is stranded instead of failing silently.
test("a peer that already pulled a restore-dropped epoch-2 edit refuses re-minted epoch-2 updates and records key_epoch_reuse", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const aliceSecond = await world.newDevice(alice);
  expect(await readText(aliceSecond, world.documentRef(document))).toBe(
    "seed\n",
  );

  await world.revoke(alice, folder, bob);
  const backup = await snapshotDatabase();

  // Alice rotates DEK to epoch 2, and aliceSecond pulls that epoch-2 edit before restore.
  await world.editDocument(alice, document, "seed\nrekeyed lost\n");
  expect(await readText(aliceSecond, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\n",
  );
  await restoreDatabase(backup);

  // Alice edits again, re-healing epoch 2 with a fresh DEK and relaying the lost edit.
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\n",
  );

  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\n",
  );
  expect(await readText(aliceSecond, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\n",
  );
  expect(incidentCodes(aliceSecond)).toEqual([
    "key_epoch_reuse document.content_key_epoch",
  ]);
  expect(incidentCodes(aliceDevice)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);

  // Local edits on the quarantined peer stay local rather than encrypting and
  // pushing under the conflicting replacement key.
  await expect(
    world.editDocument(
      alice,
      document,
      "seed\nrekeyed lost\npeer local edit\n",
      aliceSecond,
    ),
  ).rejects.toThrow(/conflicts with pinned key commitment|key_epoch_reuse/i);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\n",
  );
}, 120_000);
