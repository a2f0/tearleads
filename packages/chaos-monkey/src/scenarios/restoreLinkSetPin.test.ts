import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import {
  expectFreshCopyAndRewindOnly,
  queueUnlinkDocument,
  setupRestoredDekRotation,
  setupRestoredDekRotationWithPeer,
} from "../harness/restoreRotation";
import { incidentCodes } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// If a restore drops a writer's epoch-2 rotation and the writer's next action
// is an unlink (which rotates `1 -> 2'` via link-set mutation), persisting
// the newly committed bundle updates the local pin so subsequent edits do not
// self-quarantine with a false `key_epoch_reuse`.
test("a restore-dropped DEK rotation followed by an unlink updates the pin and lets subsequent edits converge", async () => {
  world = await World.create();
  const { alice, folder, document } = await setupRestoredDekRotation(world, {
    extraFolder: true,
    persistentAlice: true,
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

// When a post-restore unlink (`1 -> 2'`) commits on the server through the
// wasm/native placement intent lane but the HTTP 200 response is lost before
// savepoint commit, persisting the pending self-authored marker outside the
// rolled-back savepoint lets the restarted writer promote `2'` and keep
// editing without a false `key_epoch_reuse` lockout.
test("a writer recovers without self-lockout when a post-restore unlink commits on the server but the response is lost", async () => {
  world = await World.create();
  const { alice, folder, document } = await setupRestoredDekRotation(world, {
    extraFolder: true,
    persistentAlice: true,
  });

  const restarted = await world.restartDevice(alice);
  const unlinkGate = restarted.transport.hold(
    "after-response",
    (req) =>
      req.method === "POST" &&
      req.path === `/documents/${document.documentId}/unlink`,
  );
  await queueUnlinkDocument(restarted, document, folder);
  const ex = await unlinkGate.wait();
  expect(ex.status).toBe(200);
  unlinkGate.drop();

  // Confirm the server committed epoch 2 while the client lost the 200.
  const freshAlice = await world.newDevice(alice);
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);

  // Restart immediately so no in-memory state survives, then edit cleanly.
  const afterCrash = await world.restartDevice(alice);
  const finalText = "seed\nrekeyed lost\nafter lost unlink ack\n";
  await world.editDocument(alice, document, finalText, afterCrash);
  expect(await readText(freshAlice, world.documentRef(document))).toBe(
    finalText,
  );
  const codes = incidentCodes(afterCrash);
  expect(codes).not.toContain("key_epoch_reuse document.content_key_epoch");
  expect(codes).not.toContain("key_epoch_reuse document.sync");
  expect(incidentCodes(freshAlice)).toEqual([]);
}, 120_000);

// A peer with a conflicting epoch-2 pin attempting an unlink through the
// placement intent lane must refuse the unlink AND durably record exactly one
// `key_epoch_reuse document.content_key_epoch` incident outside the rolled-back
// savepoint.
test("a peer with a conflicting epoch-2 pin refuses unlink and records exactly one key_epoch_reuse incident", async () => {
  world = await World.create();
  const { alice, folder, document, peer } =
    await setupRestoredDekRotationWithPeer(world, { extraFolder: true });

  // Take `peer` offline before Alice re-heals so `peer` has zero incidents and
  // triggers the conflict through the placement intent lane.
  peer.setOnline(false);
  await world.editDocument(
    alice,
    document,
    "seed\nrekeyed lost\nafter restore\n",
  );
  expect(incidentCodes(peer)).toEqual([]);

  const historyStart = peer.transport.history.length;
  await queueUnlinkDocument(peer, document, folder);
  peer.setOnline(true);
  await peer.idle();

  // The conflicting pin refused the unlink (never succeeding with 200) and
  // recorded exactly one `key_epoch_reuse document.content_key_epoch` incident
  // outside the rolled-back placement savepoint.
  const sent = peer.transport.history.slice(historyStart);
  expect(
    sent.filter(
      (ex) =>
        ex.path === `/documents/${document.documentId}/unlink` &&
        ex.status === 200,
    ),
  ).toEqual([]);
  expect(
    sent.filter(
      (ex) =>
        ex.path === `/documents/${document.documentId}/sync` ||
        ex.path === "/documents/pulls/query",
    ),
  ).toEqual([]);
  expect(incidentCodes(peer)).toEqual([
    "key_epoch_reuse document.content_key_epoch",
  ]);
}, 120_000);
