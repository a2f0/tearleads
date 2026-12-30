import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import {
  type SharedDocument,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import { sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function assertDocText(
  w: World,
  device: Device,
  document: SharedDocument,
  expected: string,
): Promise<void> {
  expect(await readText(device, w.documentRef(document))).toBe(expected);
}

function isCommittedFrontierPull(
  documentId: string,
  req: {
    readonly method: string;
    readonly path: string;
    readonly body: unknown;
  },
): boolean {
  if (req.method !== "POST" || req.path !== `/documents/${documentId}/sync`) {
    return false;
  }
  return (
    typeof req.body === "object" &&
    req.body !== null &&
    Reflect.get(req.body, "includeCommittedFrontier") === true
  );
}

function stripCommittedVersionVector(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return body;
  const pullPage: unknown = Reflect.get(body, "pullPage");
  if (typeof pullPage !== "object" || pullPage === null) return body;
  const { committedVersionVector: _omitted, ...restPullPage } =
    pullPage as Record<string, unknown>;
  return { ...(body as Record<string, unknown>), pullPage: restPullPage };
}

// Even when other devices commit multiple new edits after a restore (pushing
// `throughUpdateCount` above the writer's pre-restore count), the API flags
// `pullPage.processedCursorMissing: true` so the restarted writer still
// detects the missing edit, relays it cleanly, and converges with all devices.
test("a restarted writer relays its lost edit even when post-restore commits raise updateCount above its baseline", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } = await sharedFolder(
    world,
    { persistentAlice: true },
  );
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, folder, carol);
  const [carolDevice] = carol.devices;
  if (!carolDevice) throw new Error("carol has no device");
  await assertDocText(world, carolDevice, document, "seed\n");

  const backup = await snapshotDatabase();
  // Keep Carol offline while Alice commits the restore-lost edit so Carol does
  // not race to pull Alice's peer ops before `restoreDatabase` (which would
  // legitimately block Carol's edits behind `409 document_sync_peer_owned`).
  await carolDevice.idle();
  carolDevice.setOnline(false);
  // Alice commits u2 (`updateCount = 2`), then goes offline before restore.
  await world.editDocument(alice, document, "seed\nalice lost\n", aliceDevice);
  aliceDevice.setOnline(false);
  await restoreDatabase(backup);
  carolDevice.setOnline(true);

  // Carol commits TWO new updates (`updateCount = 3 > 2`) before Alice returns.
  await world.editDocument(carol, document, "seed\ncarol1\n", carolDevice);
  await world.editDocument(
    carol,
    document,
    "seed\ncarol1\ncarol2\n",
    carolDevice,
  );

  const restarted = await world.restartDevice(alice);
  const aliceMerged = await readText(restarted, world.documentRef(document));
  await restarted.idle();
  const freshMerged = await readText(
    await world.newDevice(bob),
    world.documentRef(document),
  );
  for (const merged of [aliceMerged, freshMerged]) {
    expect(merged).toContain("alice lost");
    expect(merged).toContain("carol1");
    expect(merged).toContain("carol2");
  }
  expectNoSecurityIncidents(world);
}, 120_000);

// Because `document_sync_progress.reconcile_lost_ops` is set atomically inside
// the same SQLite savepoint that lowers `through_update_count`, a network
// error during the fallback committed-frontier pull (even followed by a
// restart) does not drop the reconcile obligation: the next sync requests
// `includeCommittedFrontier: true` and relays the lost op.
test("durable reconcile_lost_ops survives a failed committed-frontier pull and restart before relaying", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice } = await sharedFolder(world, {
    persistentAlice: true,
  });
  const backup = await snapshotDatabase();
  await world.editDocument(alice, document, "seed\nlost\n", aliceDevice);
  aliceDevice.setOnline(false);
  await restoreDatabase(backup);

  // First restart: start offline, strip `committedVersionVector` from page 1
  // so the client falls back to `includeCommittedFrontier: true`, and fail that
  // frontier pull with 503 after page 1 lowers `through_update_count` to 1 and
  // durably persists `reconcile_lost_ops = 1`.
  const firstRestart = await world.restartDevice(alice, aliceDevice, false);
  let failFrontierPulls = true;
  let failedFrontierPulls = 0;
  firstRestart.transport.rewriteResponses(
    (req) =>
      failFrontierPulls &&
      req.method === "POST" &&
      req.path === `/documents/${document.documentId}/sync` &&
      !isCommittedFrontierPull(document.documentId, req),
    stripCommittedVersionVector,
  );
  firstRestart.transport.overrideResponses(
    (req) =>
      failFrontierPulls && isCommittedFrontierPull(document.documentId, req),
    () => {
      failedFrontierPulls += 1;
      return Response.json(
        { error: "Simulated committed-frontier pull outage" },
        { status: 503 },
      );
    },
  );
  firstRestart.setOnline(true);
  await readText(firstRestart, world.documentRef(document));
  await firstRestart.idle();
  const firstDocSyncs = firstRestart.transport.history.filter(
    (entry) =>
      entry.method === "POST" &&
      entry.path === `/documents/${document.documentId}/sync`,
  );
  expect(
    firstDocSyncs.map((e) => ({
      status: e.status,
      frontier: isCommittedFrontierPull(document.documentId, e),
    })),
  ).toEqual(
    expect.arrayContaining([
      { status: 200, frontier: false },
      { status: 503, frontier: true },
    ]),
  );
  expect(failedFrontierPulls).toBeGreaterThanOrEqual(1);
  await assertDocText(world, await world.newDevice(bob), document, "seed\n");

  // Second restart (with the outage cleared): `through_update_count` is already
  // 1 on disk, so ONLY durable `reconcile_lost_ops = 1` triggers the retry via
  // `includeCommittedFrontier: true`.
  failFrontierPulls = false;
  const secondRestart = await world.restartDevice(alice);
  await assertDocText(world, secondRestart, document, "seed\nlost\n");
  await secondRestart.idle();
  await assertDocText(
    world,
    await world.newDevice(bob),
    document,
    "seed\nlost\n",
  );
  expectNoSecurityIncidents(world);
}, 120_000);

// Interleaved multi-writer restore (`a2 -> b3 -> a4`): even when Bob syncs
// FIRST (nothing relayable yet because `b3` depends on `a2`) and Alice only
// partially relays `a2` (leaving `a4` blocked behind `b3`), durable
// `reconcile_lost_ops = 1` stays armed on both devices until every own-peer
// operation converges automatically with zero manual edits.
test("interleaved two-writer restore converges in topological order regardless of sync order", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } = await sharedFolder(
    world,
    { persistentAlice: true, persistentBob: true },
  );
  const backup = await snapshotDatabase();

  // Causal chain dropped by restore: Alice a2 -> Bob b3 -> Alice a4.
  await world.editDocument(alice, document, "seed\na2\n", aliceDevice);
  await assertDocText(world, bobDevice, document, "seed\na2\n");
  await world.editDocument(bob, document, "seed\na2\nb3\n", bobDevice);
  await assertDocText(world, aliceDevice, document, "seed\na2\nb3\n");
  await world.editDocument(alice, document, "seed\na2\nb3\na4\n", aliceDevice);
  await assertDocText(world, bobDevice, document, "seed\na2\nb3\na4\n");

  await restoreDatabase(backup);

  // 1) Bob syncs FIRST: `b3` depends on missing `a2`, so server stays at seed
  //    while Bob keeps `reconcile_lost_ops = 1` durably armed on disk.
  await readText(bobDevice, world.documentRef(document));
  await bobDevice.idle();
  const fresh = await world.newDevice(bob);
  await assertDocText(world, fresh, document, "seed\n");

  // 2) Keep Bob offline while Alice restarts and syncs: Alice relays `a2`
  //    while keeping `reconcile_lost_ops = 1` because `a4` still awaits `b3`.
  bobDevice.setOnline(false);
  const restartedAlice = await world.restartDevice(alice);
  await readText(restartedAlice, world.documentRef(document));
  await restartedAlice.idle();
  await assertDocText(world, fresh, document, "seed\na2\n");

  // 3) Restart Bob (proving `reconcile_lost_ops = 1` survived Bob's restart
  //    while waiting on `a2`) and keep Alice offline to verify Bob relays `b3`.
  restartedAlice.setOnline(false);
  const restartedBob = await world.restartDevice(bob);
  await readText(restartedBob, world.documentRef(document));
  await restartedBob.idle();
  await assertDocText(world, fresh, document, "seed\na2\nb3\n");

  // 4) Bring Alice back online and sync: `b3` is now on the server, so Alice
  //    relays `a4` and all devices converge automatically with zero edits.
  restartedAlice.setOnline(true);
  await readText(restartedAlice, world.documentRef(document));
  await restartedAlice.idle();
  await assertDocText(world, fresh, document, "seed\na2\nb3\na4\n");
  expectNoSecurityIncidents(world);
}, 120_000);

// A read-only collaborator that saw a restore-dropped update clears
// `reconcile_lost_ops = 0` on its first post-restore sync (since it holds zero
// own-peer ops) instead of re-syncing the document on every subsequent open.
test("a read-only collaborator clears reconcile_lost_ops after a restore without re-syncing on later opens", async () => {
  world = await World.create();
  const { alice, folder, document, aliceDevice } = await sharedFolder(world, {
    persistentAlice: true,
  });
  const reader = await world.register("reader", { persistent: true });
  await world.addToOrganization(alice, reader);
  await (await aliceDevice.tree()).shareWithUser(
    folder.id,
    reader.userId,
    "read",
  );
  const [readerDevice] = reader.devices;
  if (!readerDevice) throw new Error("reader has no device");
  await assertDocText(world, readerDevice, document, "seed\n");

  const backup = await snapshotDatabase();
  await world.editDocument(alice, document, "seed\nalice-edit\n", aliceDevice);
  await assertDocText(world, readerDevice, document, "seed\nalice-edit\n");
  aliceDevice.setOnline(false);
  await restoreDatabase(backup);

  // Reader syncs after restore: sees `throughUpdateCount` drop 2 -> 1, marks
  // and immediately clears `reconcile_lost_ops = 0` before the write-access check.
  const restartedReader = await world.restartDevice(reader);
  await readText(restartedReader, world.documentRef(document));
  await restartedReader.idle();
  const countDocSyncs = (device: Device) =>
    device.transport.history.filter(
      (entry) =>
        entry.method === "POST" &&
        entry.path === `/documents/${document.documentId}/sync`,
    ).length;
  const syncsAfterFirstRestart = countDocSyncs(restartedReader);
  expect(syncsAfterFirstRestart).toBeGreaterThanOrEqual(1);

  // Restarting and passively opening the document (`remoteSyncMode: "startup"`)
  // issues zero additional document sync requests (marker cleared on disk).
  const secondReaderRestart = await world.restartDevice(reader);
  await secondReaderRestart.idle();
  const localId =
    await secondReaderRestart.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
  if (!localId) throw new Error("reader lost local document row");
  const store = secondReaderRestart.sdk.documents.open(
    { containerId: folder.id, documentId: document.documentId, localId },
    { remoteSyncMode: "startup" },
  );
  await store.ensureInitialized();
  await secondReaderRestart.idle();
  expect(countDocSyncs(secondReaderRestart)).toBe(syncsAfterFirstRestart);
  expectNoSecurityIncidents(world);
}, 120_000);
