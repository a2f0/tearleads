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

async function setupRestoredDekRotation(
  currentWorld: World,
  options: {
    persistentAlice?: boolean;
    extraFolder?: boolean;
    beforeRestore?: (
      shared: Awaited<ReturnType<typeof sharedFolder>>,
    ) => Promise<void>;
  } = {},
) {
  const shared = await sharedFolder(
    currentWorld,
    options.persistentAlice !== undefined
      ? { persistentAlice: options.persistentAlice }
      : undefined,
  );
  const aux = options.extraFolder
    ? await currentWorld.createFolder(
        shared.alice,
        currentWorld.root(shared.alice),
        "Aux",
      )
    : null;
  if (aux) {
    await currentWorld.linkDocument(shared.alice, shared.document, aux);
  }
  await currentWorld.revoke(shared.alice, shared.folder, shared.bob);
  const backup = await snapshotDatabase();
  await currentWorld.editDocument(
    shared.alice,
    shared.document,
    "seed\nrekeyed lost\n",
  );
  expect(
    await currentWorld.contentKeyEpoch(shared.alice, shared.document),
  ).toBe(2);
  if (options.beforeRestore) {
    await options.beforeRestore(shared);
  }
  await restoreDatabase(backup);
  return shared;
}

async function expectFreshCopyAndRewindOnly(
  currentWorld: World,
  alice: Awaited<ReturnType<typeof sharedFolder>>["alice"],
  document: Awaited<ReturnType<typeof sharedFolder>>["document"],
  writer: Awaited<ReturnType<typeof sharedFolder>>["aliceDevice"],
  expectedText: string,
) {
  const freshAlice = await currentWorld.newDevice(alice);
  expect(await readText(freshAlice, currentWorld.documentRef(document))).toBe(
    expectedText,
  );
  expect(incidentCodes(writer)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
  return freshAlice;
}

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
  const { alice, document, aliceDevice, bobDevice } =
    await setupRestoredDekRotation(world);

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
  const { alice, document } = await setupRestoredDekRotation(world, {
    persistentAlice: true,
  });

  const restarted = await world.restartDevice(alice);
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restart\n",
    restarted,
  );
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  const freshAlice = await expectFreshCopyAndRewindOnly(
    world,
    alice,
    document,
    restarted,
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
  const currentWorld = await World.create();
  world = currentWorld;
  let aliceSecond: Awaited<ReturnType<World["newDevice"]>> | null = null;
  let repairedEpoch2Backup: Awaited<
    ReturnType<typeof snapshotDatabase>
  > | null = null;
  const { alice, document, aliceDevice } = await setupRestoredDekRotation(
    currentWorld,
    {
      beforeRestore: async (shared) => {
        aliceSecond = await currentWorld.newDevice(shared.alice);
        expect(
          await readText(
            aliceSecond,
            currentWorld.documentRef(shared.document),
          ),
        ).toBe("seed\nrekeyed lost\n");
        repairedEpoch2Backup = await snapshotDatabase();
      },
    },
  );
  if (!aliceSecond || !repairedEpoch2Backup) {
    throw new Error("Expected peer device and epoch-2 snapshot");
  }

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
  // pushing under the conflicting replacement key, and MUST NOT append a
  // duplicate generic `key_epoch_reuse document.sync` incident.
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
  expect(incidentCodes(aliceSecond)).toEqual([
    "key_epoch_reuse document.content_key_epoch",
  ]);

  // If the server is repaired back to the pinned epoch-2 state, the peer
  // unblocks on its next edit without requiring a restart.
  await restoreDatabase(repairedEpoch2Backup);
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\npeer repaired edit\n",
    aliceSecond,
  );
  const repairedReader = await world.newDevice(alice);
  expect(await readText(repairedReader, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\npeer repaired edit\n",
  );
}, 120_000);

// If a restore drops a writer's epoch-2 rotation and the writer's next action
// is an unlink (which rotates `1 -> 2'` via link-set mutation), persisting
// the newly committed bundle updates the local pin so subsequent edits do not
// self-quarantine with a false `key_epoch_reuse`.
test("a restore-dropped DEK rotation followed by an unlink updates the pin and lets subsequent edits converge", async () => {
  world = await World.create();
  const { alice, folder, document } = await setupRestoredDekRotation(world, {
    persistentAlice: true,
    extraFolder: true,
  });

  // Restart so the device fetches live epoch 1, then unlink `folder` (`1 -> 2'`).
  const restarted = await world.restartDevice(alice);
  await world.unlinkDocument(alice, document, folder);
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  // Follow-up edit under the writer's own unlink-rotated epoch-2 key must land.
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter unlink\n",
    restarted,
  );
  await expectFreshCopyAndRewindOnly(
    world,
    alice,
    document,
    restarted,
    "seed\nrekeyed lost\nafter unlink\n",
  );
}, 120_000);

// When a post-restore stale-heal push commits `1 -> 2'` on the server but the
// HTTP response is lost before local settlement, the pre-POST pending
// self-authored commitment marker lets the restarted writer recognize its own
// committed `2'` on retry instead of tripping a false `key_epoch_reuse`.
test("a writer recovers without self-lockout when a post-restore heal commits on the server but the response is lost", async () => {
  world = await World.create();
  const { alice, document, aliceDevice } = await setupRestoredDekRotation(
    world,
    { persistentAlice: true },
  );

  const isHealSync = (req: { method: string; path: string; body: unknown }) =>
    req.method === "POST" &&
    req.path === `/documents/${document.documentId}/sync` &&
    typeof req.body === "object" &&
    req.body !== null &&
    "contentKeyBundle" in req.body;

  // Open the document first, then gate the stale-heal pushes so the 409 relay
  // passes through and the committing 200 response is dropped before local ack.
  const store = await readDocument(aliceDevice, world.documentRef(document));
  if (!store) throw aliceDevice.failure("cannot open document");
  const firstHeal = aliceDevice.transport.hold("after-response", isHealSync);
  const secondHeal = aliceDevice.transport.hold("after-response", isHealSync);

  await store.setText("seed\nrekeyed lost\nlost ack\n");

  const ex1 = await firstHeal.wait();
  if (ex1.status === 200) {
    firstHeal.drop();
    secondHeal.release();
  } else {
    firstHeal.release();
    const ex2 = await secondHeal.wait();
    expect(ex2.status).toBe(200);
    secondHeal.drop();
  }

  // Confirm the server committed epoch 2 even though the client lost the 200.
  const freshAlice = await world.newDevice(alice);
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  // Restart the writer before any local settlement of the dropped 200; retry
  // and follow-up edits must converge without self-quarantining.
  const restarted = await world.restartDevice(alice);
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nlost ack\nrecovered\n",
    restarted,
  );
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nlost ack\nrecovered\n",
  );
  expect(incidentCodes(restarted)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
}, 120_000);
