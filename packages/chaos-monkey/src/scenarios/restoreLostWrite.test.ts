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
  expectFreshCopyAndRewindOnly,
  setupRestoredDekRotation,
  setupRestoredDekRotationWithPeer,
} from "../harness/restoreRotation";
import { rotateDiscoveryCursorKey } from "../harness/serverFaults";
import {
  incidentCodes,
  refusalCodes,
  sharedFolder,
} from "../harness/sharedFolder";

let world: World | null = null;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  world?.dispose();
  world = null;
});

// A restore drops an edit. Editing an already-open store without pulling
// hits `document_sync_dependency_uncommitted`, relays the lost ops, and converges.
test("a writer sends a restore-lost edit again with its next edit", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  const store = await readDocument(aliceDevice, world.documentRef(document));
  if (!store) throw aliceDevice.failure("cannot open document");
  await store.setText("seed\nlost\n");
  await aliceDevice.idle();
  await restoreDatabase(backup);

  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("seed\n");

  await store.setText("seed\nlost\nafter\n");
  await aliceDevice.idle();
  expect(refusalCodes(aliceDevice)).toContain(
    "document_sync_dependency_uncommitted",
  );
  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nlost\nafter\n",
  );
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nlost\nafter\n",
  );
  expectNoSecurityIncidents(world);
}, 120_000);

async function setupRestoredLostEdit(
  currentWorld: World,
  options: {
    readonly bobReadsBeforeRestore?: boolean;
    readonly aliceOfflineBeforeRestore?: boolean;
  } = {},
) {
  const shared = await sharedFolder(currentWorld, { persistentAlice: true });
  const backup = await snapshotDatabase();
  await currentWorld.editDocument(
    shared.alice,
    shared.document,
    "seed\nlost\n",
  );
  if (options.bobReadsBeforeRestore) {
    expect(
      await readText(
        shared.bobDevice,
        currentWorld.documentRef(shared.document),
      ),
    ).toBe("seed\nlost\n");
  }
  if (options.aliceOfflineBeforeRestore) {
    shared.aliceDevice.setOnline(false);
  }
  await restoreDatabase(backup);
  return shared;
}

// Syncing on a restarted writer detects the update-log regression, inspects
// the server frontier, and auto-relays missing own-peer ops without editing.
test("a restarted writer automatically relays restore-lost edits on sync and unblocks collaborators", async () => {
  world = await World.create();
  const { alice, bob, document, bobDevice } = await setupRestoredLostEdit(
    world,
    { bobReadsBeforeRestore: true },
  );

  // Syncing the document after restart automatically relays Alice's lost edit
  // without any manual edit, so fresh installs and collaborators converge.
  const restarted = await world.restartDevice(alice);
  expect(await readText(restarted, world.documentRef(document))).toBe(
    "seed\nlost\n",
  );
  await restarted.idle();
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nlost\n",
  );

  // Bob's follow-up edit succeeds on the first try with zero peer-ownership refusals.
  await world.editDocument(bob, document, "seed\nlost\nbob\n", bobDevice);
  expect(refusalCodes(bobDevice)).not.toContain("document_sync_peer_owned");
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nlost\nbob\n",
  );
  expect(await readText(restarted, world.documentRef(document))).toBe(
    "seed\nlost\nbob\n",
  );
  expectNoSecurityIncidents(world);
}, 120_000);

// Rotating `drizzle.discovery_cursor_key` lets background startup discovery
// detect the regressed update count and relay lost edits without opening the note.
test("discovery cursor rotation lets a restarted writer relay lost edits during background sync", async () => {
  world = await World.create();
  const { alice, bob, document } = await setupRestoredLostEdit(world);
  cleanups.push(await rotateDiscoveryCursorKey());

  const restarted = await world.restartDevice(alice);
  await restarted.idle();
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nlost\n",
  );
  expectNoSecurityIncidents(world);
}, 120_000);

// While the writer is offline, collaborators hit `document_sync_peer_owned`
// (`PeerOwnership.tla`), can save a copy safely, and unblock once the writer syncs.
test("while the original writer is offline, collaborators hit document_sync_peer_owned and can save a copy until the writer syncs", async () => {
  world = await World.create();
  const { alice, bob, folder, document, bobDevice } =
    await setupRestoredLostEdit(world, {
      aliceOfflineBeforeRestore: true,
      bobReadsBeforeRestore: true,
    });

  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("seed\n");

  await expect(
    world.editDocument(bob, document, "seed\nlost\nbob\n", bobDevice),
  ).rejects.toThrow("Document peer is owned by another device");
  expect(refusalCodes(bobDevice)).toContain("document_sync_peer_owned");

  // Safe explicit recovery if Alice's device is permanently gone: save a copy
  // into a fresh document, which owns a fresh peer and syncs immediately.
  const copy = await world.createDocument(bob, folder, "seed\nlost\nbob\n");
  expect(await readText(fresh, world.documentRef(copy))).toBe(
    "seed\nlost\nbob\n",
  );

  // If Alice's device instead returns later and syncs (no manual edit needed),
  // her lost edit relays automatically and Bob's queued edit lands on the original.
  const restarted = await world.restartDevice(alice);
  // Bob's device tries again by itself, so his line may be there already.
  expect(await readText(restarted, world.documentRef(document))).toStartWith(
    "seed\nlost\n",
  );
  await restarted.idle();
  await readText(bobDevice, world.documentRef(document));
  await bobDevice.idle();
  for (const device of [fresh, restarted]) {
    expect(await readText(device, world.documentRef(document))).toBe(
      "seed\nlost\nbob\n",
    );
  }
}, 120_000);

// Opening + editing after a restore-dropped DEK rotation audits the rewind,
// auto-relays lost ops, re-heals epoch 1 -> 2 with zero 400/409s, and converges.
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
  expect(refusalCodes(aliceDevice)).toEqual([]);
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
// the restore, and the writer then re-heals epoch 2 with a new validly
// writer-signed `SignedDocumentContentKeyBundle` (`#4140`), that peer verifies
// the writer's authority on the replacement bundle, refreshes its local epoch-2
// key, pulls the re-healed updates, and converges cleanly without quarantine or
// false security incidents.
test("a peer that already pulled a restore-dropped epoch-2 edit refreshes to the re-healed writer-signed key and converges", async () => {
  world = await World.create();
  const {
    alice,
    document,
    aliceDevice,
    peer: aliceSecond,
  } = await setupRestoredDekRotationWithPeer(world);

  // Alice edits again, re-healing epoch 2 with a fresh writer-signed DEK and
  // relaying the lost edit while auditing the server epoch rewind.
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\n",
  );

  const freshAlice = await world.newDevice(alice);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\n",
  );
  // The peer that held the dropped epoch-2 key accepts the writer-signed
  // replacement bundle and converges with zero security incidents.
  expect(await readText(aliceSecond, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\n",
  );
  expect(incidentCodes(aliceSecond)).toEqual([]);
  expect(incidentCodes(aliceDevice)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);

  // Follow-up edits from the refreshed peer land cleanly and converge everywhere.
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\nsecond device\n",
    aliceSecond,
  );
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\nsecond device\n",
  );
  expect(await readText(aliceDevice, world.documentRef(document))).toBe(
    "seed\nrekeyed lost\nafter restore\nsecond device\n",
  );
  expect(incidentCodes(aliceSecond)).toEqual([]);
}, 120_000);

// An offline peer that already cached the restore-dropped epoch-2 projection
// and queues a text edit before any pull hits a 400 commitment mismatch once
// it reconnects after the writer re-healed `1 -> 2'`. Evicting its cached
// projection, verifying the fresh writer-signed `2'` bundle, and retrying once
// lets the offline edit land and converge with zero incidents on the peer.
test("an offline peer with a cached dropped epoch-2 projection recovers a queued edit after writer re-heal", async () => {
  const currentWorld = await World.create();
  world = currentWorld;
  const peerState: {
    device: Awaited<ReturnType<typeof currentWorld.newDevice>> | null;
    store: Awaited<ReturnType<typeof readDocument>>;
  } = { device: null, store: null };
  const { alice, document, aliceDevice } = await setupRestoredDekRotation(
    currentWorld,
    {
      beforeSnapshot: async (s) => {
        const peer = await currentWorld.newDevice(s.alice);
        expect(await readText(peer, currentWorld.documentRef(s.document))).toBe(
          "seed\n",
        );
        peerState.device = peer;
      },
      beforeRestore: async (s) => {
        if (!peerState.device) throw new Error("Expected peer device");
        const store = await readDocument(
          peerState.device,
          currentWorld.documentRef(s.document),
        );
        if (!store) throw peerState.device.failure("cannot open peer document");
        expect(store.getSnapshot().text).toBe("seed\nrekeyed lost\n");
        peerState.store = store;
        // Go offline BEFORE restore & re-heal so the peer keeps its cached
        // dropped epoch-2 projection and misses all realtime invalidations.
        peerState.device.setOnline(false);
      },
    },
  );
  if (!peerState.device || !peerState.store) {
    throw new Error("Expected offline peer store");
  }
  const aliceSecond = peerState.device;
  const peerStore = peerState.store;

  // Writer re-heals epoch 1 -> 2' with a fresh random DEK while peer is offline.
  await currentWorld.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\n",
  );

  // Offline peer edits directly against its cached epoch-2 projection before
  // any pull, then reconnects.
  await peerStore.setText("seed\nrekeyed lost\noffline peer edit\n");
  aliceSecond.setOnline(true);
  await aliceSecond.idle();
  await aliceDevice.idle();

  const freshAlice = await currentWorld.newDevice(alice);
  const merged = await readText(freshAlice, currentWorld.documentRef(document));
  expect(merged).toContain("rekeyed lost");
  expect(merged).toContain("after restore");
  expect(merged).toContain("offline peer edit");
  expect(await readText(aliceDevice, currentWorld.documentRef(document))).toBe(
    merged,
  );
  expect(await readText(aliceSecond, currentWorld.documentRef(document))).toBe(
    merged,
  );
  expect(incidentCodes(aliceSecond)).toEqual([]);
  expect(incidentCodes(aliceDevice)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
}, 120_000);

// When a post-restore stale-heal push commits `1 -> 2'` on the server but the
// HTTP response is lost before local settlement, the restarted writer accepts
// its writer-signed epoch-2 replacement bundle on retry and converges cleanly.
test("a writer recovers without self-lockout when a post-restore heal commits on the server but the response is lost", async () => {
  const currentWorld = await World.create();
  world = currentWorld;
  const openState: { store: Awaited<ReturnType<typeof readDocument>> } = {
    store: null,
  };
  const { alice, document, aliceDevice } = await setupRestoredDekRotation(
    currentWorld,
    {
      beforeRestore: async (s) => {
        // Open the store BEFORE restore so the subsequent post-restore edit
        // directly triggers the `1 -> 2'` stale-heal push under our network gate.
        openState.store = await readDocument(
          s.aliceDevice,
          currentWorld.documentRef(s.document),
        );
      },
      persistentAlice: true,
    },
  );
  if (!openState.store) throw aliceDevice.failure("cannot open document");

  const isHealSync = (req: { method: string; path: string; body: unknown }) =>
    req.method === "POST" &&
    req.path === `/documents/${document.documentId}/sync` &&
    typeof req.body === "object" &&
    req.body !== null &&
    "contentKeyBundle" in req.body;

  const firstHeal = aliceDevice.transport.hold("after-response", isHealSync);
  const secondHeal = aliceDevice.transport.hold("after-response", isHealSync);

  await openState.store.setText("seed\nrekeyed lost\nlost ack\n");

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
