import { afterEach, expect, test } from "bun:test";
import { World } from "../../harness/world";
import {
  expectRetryConverged,
  holdDocument,
  loseCommittedCreate,
  lostCreateInDrafts,
  moveDocument,
  queuedWrites,
  retryLostCreate,
} from "./createRetryAfterPeerChange.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Moving a folder rotates its key, so the document's content key is still
// wrapped to the superseded folder key when the create is retried. A device
// that already held the document heals that on its next write; so does the
// one adopting it.
test("a create retried after a peer moved its folder settles under the rotated folder key", async () => {
  world = await World.create();
  const { alice, archive, drafts, lost } = await lostCreateInDrafts(world);
  const peer = await world.newDevice(alice);
  await peer.holdFolder(drafts.id);
  await peer.holdFolder(archive.id);
  const moved = await (await peer.tree()).moveContainer(drafts.id, archive.id);
  if (!moved) throw peer.failure("could not move Drafts");
  await peer.idle();
  world.model.moveContainer(drafts.id, archive.id);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [drafts]);
}, 240_000);

// A revoke rotates the folder key too. The retried create's queued edit must
// land under a content key the revoked member never held.
test("a create retried after a peer revoked a member of its folder settles without disclosing the queued edit", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const drafts = await world.createFolder(alice, world.root(alice), "Drafts");
  const lost = await loseCommittedCreate(world, alice, drafts);
  const peer = await world.newDevice(alice);
  await peer.holdFolder(drafts.id);
  await world.shareWithUser(alice, drafts, bob, peer);
  await world.revoke(alice, drafts, bob, peer);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [drafts]);
}, 240_000);

async function setupSharedPair(
  firstName: string,
  secondName: string,
  shareSecond: boolean,
) {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob", { persistent: true });
  await world.addToOrganization(alice, bob);
  const root = world.root(alice);
  const first = await world.createFolder(alice, root, firstName);
  const second = await world.createFolder(alice, root, secondName);
  await world.shareWithUser(alice, first, bob);
  if (shareSecond) await world.shareWithUser(alice, second, bob);
  const [owner] = alice.devices;
  const [member] = bob.devices;
  if (!owner || !member) throw new Error("Expected original devices");
  await member.holdFolder(first.id);
  if (shareSecond) await member.holdFolder(second.id);
  return { alice, bob, first, member, owner, second };
}

async function expectLinkedIds(
  device: Awaited<ReturnType<typeof lostCreateInDrafts>>["lost"]["device"],
  documentId: string,
  expected: string[],
): Promise<void> {
  const linked = await device.sdk.containerContents
    .documentQueries()
    .listLinkedContainerIdsByDocumentIds([documentId]);
  expect([...(linked.get(documentId) ?? [])]).toEqual(expected);
}

// A member creates a document in a folder shared with him, and the owner
// moves it somewhere he cannot read before his device retries. His device
// cannot adopt a document it may not read: the queued create says access was
// lost, as a held document's queued edit would, and it is no failed lane.
// When the owner moves the document back, the same create settles.
test("a create retried after its document left the author's reach waits for access and then settles", async () => {
  const {
    bob,
    first: shared,
    owner,
    second: kept,
  } = await setupSharedPair("Shared", "Kept", false);
  if (!world) throw new Error("Expected world");
  const lost = await loseCommittedCreate(world, bob, shared);
  await moveDocument(world, owner, lost.document, shared, kept);

  const { device, store } = await retryLostCreate(world, bob, lost);
  expect({
    documentId: store.getSnapshot().documentId,
    failedLanes: device.failedLanes(),
    queued: await queuedWrites(device, lost),
  }).toEqual({
    documentId: null,
    failedLanes: [],
    queued: [
      {
        category: "access-lost",
        primaryRefusalCode: "write_access_denied",
        status: "error",
      },
    ],
  });

  await moveDocument(world, owner, lost.document, kept, shared);
  await store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await device.idle();
  await expectRetryConverged(world, bob, lost, device, [shared]);
}, 240_000);

async function moveUnsentDocTo(
  device: Awaited<ReturnType<typeof lostCreateInDrafts>>["lost"]["device"],
  localId: string,
  targetContainerId: string,
): Promise<void> {
  const note = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  if (!note) throw device.failure("missing unsent document");
  const moved = await device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note,
      setLinkedContainerIdsForDocument: () => undefined,
      targetContainerId,
    });
  expect(moved.note?.containerId).toBe(targetContainerId);
}

// Moving an unsent document locally before its lost create is retried keeps
// the earlier POST /documents target recorded, so adoption still proves the
// birth manifest is this user's own create and replays the move into Archive.
async function runOwnDeviceMoveRetry(seedOnly: boolean): Promise<void> {
  world = await World.create();
  const { alice, archive, drafts, lost } = await lostCreateInDrafts(
    world,
    seedOnly,
  );
  await moveUnsentDocTo(lost.device, lost.localId, archive.id);
  await lost.device.idle();

  const { device } = await retryLostCreate(world, alice, lost);
  world.model.linkDocument(lost.document.documentId, archive.id);
  world.model.unlinkDocument(lost.document.documentId, drafts.id);
  await expectRetryConverged(world, alice, lost, device, [archive]);
}

test(
  "a create retried after its own device moved the unsent document settles in the new folder",
  () => runOwnDeviceMoveRetry(false),
  240_000,
);

test(
  "a seeded create retried after its own device moved the unsent document settles in the new folder",
  () => runOwnDeviceMoveRetry(true),
  240_000,
);

// If a peer linked the committed document into another folder while this device
// moved its unsent copy to Archive, adoption preserves the peer's link while
// replaying the move out of Drafts into Archive.
test("a create retried after a peer linked another folder and the author moved it preserves both", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const root = world.root(alice);
  const drafts = await world.createFolder(alice, root, "Drafts");
  const archive = await world.createFolder(alice, root, "Archive");
  const shared = await world.createFolder(alice, root, "Shared");
  const lost = await loseCommittedCreate(world, alice, drafts);
  const peer = await world.newDevice(alice);
  await holdDocument(world, peer, lost.document, [shared]);
  await world.linkDocument(alice, lost.document, shared, peer);

  await moveUnsentDocTo(lost.device, lost.localId, archive.id);
  await lost.device.idle();

  const { device } = await retryLostCreate(world, alice, lost);
  world.model.linkDocument(lost.document.documentId, archive.id);
  world.model.unlinkDocument(lost.document.documentId, drafts.id);
  await expectRetryConverged(world, alice, lost, device, [archive, shared]);
}, 240_000);

async function expectFreshFolders(
  current: World,
  actor: Parameters<World["newDevice"]>[0],
  documentId: string,
  presentFolderId: string,
  absentFolderId: string,
): Promise<void> {
  const fresh = await current.newDevice(actor);
  await fresh.holdFolder(presentFolderId);
  await fresh.holdFolder(absentFolderId);
  const [inPresent, inAbsent] = await Promise.all([
    fresh.sdk.containerContents.discoverContainerDocuments(presentFolderId),
    fresh.sdk.containerContents.discoverContainerDocuments(absentFolderId),
  ]);
  expect(inPresent?.some((row) => row.documentId === documentId)).toBe(true);
  expect(inAbsent?.some((row) => row.documentId === documentId)).toBe(false);
}

async function createSyncedDocAndHoldMove(
  device: Awaited<ReturnType<typeof lostCreateInDrafts>>["lost"]["device"],
  fromId: string,
  toId: string,
  text: string,
) {
  const localId = crypto.randomUUID();
  const store = device.sdk.documents.open({ containerId: fromId, localId });
  await store.setText(text);
  await device.idle();
  const documentId = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  )?.documentId;
  if (!documentId) throw new Error("Expected synced documentId");
  const linkHold = device.transport.hold(
    "before-request",
    (req) =>
      req.method === "POST" && req.path === `/documents/${documentId}/link`,
  );
  await moveUnsentDocTo(device, localId, toId);
  await linkHold.wait();
  return { documentId, linkHold, localId };
}

// Moving an unsent document while its POST /documents is already in flight
// must keep the local placement in Archive and queue a document.move once the
// 200 OK create response arrives, rather than snapping back to Drafts.
test("moving an unsent document while its create is in flight settles in the new folder", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const root = world.root(alice);
  const drafts = await world.createFolder(alice, root, "Drafts");
  const archive = await world.createFolder(alice, root, "Archive");
  const [device] = alice.devices;
  if (!device) throw new Error("Expected Alice's device");

  const inFlight = device.transport.hold(
    "after-response",
    (req) => req.method === "POST" && req.path === "/documents",
  );
  const localId = crypto.randomUUID();
  const store = device.sdk.documents.open({
    containerId: drafts.id,
    localId,
  });
  await store.setText("moved while create was in flight");
  const committed = await inFlight.wait();
  expect(committed.status).toBe(200);
  const documentId = (committed.responseBody as { id?: string } | null)?.id;
  if (!documentId) throw new Error("Expected document id from create response");

  await moveUnsentDocTo(device, localId, archive.id);
  // List Drafts while the create response is still held so discovery sees the
  // committed document before promotion completes without creating a duplicate.
  await device.sdk.containerContents.discoverContainerDocuments(drafts.id);
  inFlight.release();
  await device.idle();

  const matchingRows =
    (await device.sdk.documents.list())?.rows.filter(
      (row) => row.documentId === documentId,
    ) ?? [];
  expect(
    matchingRows.map((row) => ({ containerId: row.containerId, id: row.id })),
  ).toEqual([{ containerId: archive.id, id: localId }]);
  expect(device.failedLanes()).toEqual([]);
  await expectLinkedIds(device, documentId, [archive.id]);
  await expectFreshFolders(world, alice, documentId, archive.id, drafts.id);
}, 240_000);

// If a document-lane listing was skipped while a document.placement move was
// pending and the move is later refused on a still-readable document, parking
// the intent reconciles local placement from the verified server head instead
// of stranding the document in the optimistic destination folder.
test("a refused placement move reconciles local placement after a skipped listing", async () => {
  const {
    alice,
    bob,
    first: drafts,
    member: bobDevice,
    second: archive,
  } = await setupSharedPair("Drafts", "Archive", true);
  if (!world) throw new Error("Expected world");

  const { documentId, linkHold, localId } = await createSyncedDocAndHoldMove(
    bobDevice,
    drafts.id,
    archive.id,
    "move refused after listing skipped",
  );

  // Listing Drafts while the move to Archive is pending skips overwriting the
  // optimistic Archive placement; revoking Archive then makes replay return 403.
  await bobDevice.sdk.containerContents.discoverContainerDocuments(drafts.id);
  await world.revoke(alice, archive, bob);
  linkHold.release();
  await bobDevice.idle();

  expect(bobDevice.failedLanes()).toEqual([]);
  const after = (await bobDevice.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  expect(after?.containerId).toBe(drafts.id);
  await expectLinkedIds(bobDevice, documentId, [drafts.id]);

  // Moving to another writable folder after the refusal must not re-attempt
  // the refused Archive target and must settle cleanly in Third.
  const third = await world.createFolder(alice, world.root(alice), "Third");
  await world.shareWithUser(alice, third, bob);
  await bobDevice.holdFolder(third.id);
  await moveUnsentDocTo(bobDevice, localId, third.id);
  await bobDevice.idle();
  expect(bobDevice.failedLanes()).toEqual([]);
  await expectLinkedIds(bobDevice, documentId, [third.id]);
  const pendingAfterMove = (
    await bobDevice.sdk.containerContents.documentQueries().listPendingWrites()
  ).filter((item) => item.localId === localId);
  expect(pendingAfterMove).toEqual([]);
}, 240_000);

// Canceling a refused move whose local placement already reconciled to a third
// folder moved by a peer must dismiss the parked intent without re-linking the
// old source folder.
test("canceling a refused move reconciled to a peer-moved folder does not re-link the old source", async () => {
  const {
    alice,
    bob,
    first: drafts,
    member: bobDevice,
    owner: aliceDevice,
    second: archive,
  } = await setupSharedPair("Drafts", "Archive", true);
  if (!world) throw new Error("Expected world");
  const peerFolder = await world.createFolder(
    alice,
    world.root(alice),
    "PeerFolder",
  );
  await world.shareWithUser(alice, peerFolder, bob);
  await bobDevice.holdFolder(peerFolder.id);

  const { documentId, linkHold, localId } = await createSyncedDocAndHoldMove(
    bobDevice,
    drafts.id,
    archive.id,
    "moved by peer before cancel",
  );
  world.model.addDocument(documentId, drafts.id, "moved by peer before cancel");

  // Owner moves the doc to PeerFolder and revokes Archive so Bob's move parks
  // and reconciles local placement to [PeerFolder].
  await moveDocument(
    world,
    aliceDevice,
    { containerId: drafts.id, documentId },
    drafts,
    peerFolder,
  );
  await world.revoke(alice, archive, bob);
  linkHold.release();
  await bobDevice.idle();

  expect(bobDevice.failedLanes()).toEqual([]);
  await expectLinkedIds(bobDevice, documentId, [peerFolder.id]);

  // Canceling the parked move must dismiss it while keeping [PeerFolder] only.
  const cancelled = await bobDevice.sdk.containerContents
    .documentLinks()
    .cancelDocumentMove({ localId });
  expect(cancelled).toEqual({
    cancelled: true,
    restoredContainerId: peerFolder.id,
  });
  await expectLinkedIds(bobDevice, documentId, [peerFolder.id]);
  await bobDevice.idle();
  expect(bobDevice.failedLanes()).toEqual([]);
  await expectLinkedIds(bobDevice, documentId, [peerFolder.id]);
  await expectFreshFolders(world, alice, documentId, peerFolder.id, drafts.id);
}, 240_000);

// When a peer already linked Archive alongside Drafts, canceling a queued
// Keep(Archive)+Unlink(Drafts) move via cancelDocumentMove must restore
// [Archive, Drafts] without dropping the peer's Archive link.
test("canceling a Keep+Unlink move preserves the peer's destination link", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const root = world.root(alice);
  const drafts = await world.createFolder(alice, root, "Drafts");
  const archive = await world.createFolder(alice, root, "Archive");
  const [device] = alice.devices;
  if (!device) throw new Error("Expected Alice's device");

  const localId = crypto.randomUUID();
  const store = device.sdk.documents.open({ containerId: drafts.id, localId });
  await store.setText("keep plus unlink cancel");
  await device.idle();
  const documentId = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  )?.documentId;
  if (!documentId) throw new Error("Expected synced documentId");
  world.model.addDocument(documentId, drafts.id, "keep plus unlink cancel");

  const peer = await world.newDevice(alice);
  await holdDocument(world, peer, { containerId: drafts.id, documentId }, [
    archive,
  ]);
  await world.linkDocument(
    alice,
    { containerId: drafts.id, documentId },
    archive,
    peer,
  );
  await device.sdk.containerContents.discoverContainerDocuments(archive.id);
  await device.idle();
  const expectedBoth = [drafts.id, archive.id].sort();
  await expectLinkedIds(device, documentId, expectedBoth);

  // Offline move to Archive with replaceLinkedContainers=true queues Keep(Archive)+Unlink(Drafts).
  device.setOnline(false);
  const note = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  if (!note) throw device.failure("missing note");
  await device.sdk.containerContents.documentLinks().moveDocumentToContainer({
    expandNode: () => undefined,
    mergeDocumentSummary: () => undefined,
    note,
    replaceLinkedContainers: true,
    setLinkedContainerIdsForDocument: () => undefined,
    sourceContainerId: drafts.id,
    targetContainerId: archive.id,
  });
  await expectLinkedIds(device, documentId, [archive.id]);

  // Canceling must invert targets cleanly: Keep(Archive) stays, Unlink(Drafts) restores.
  const cancelled = await device.sdk.containerContents
    .documentLinks()
    .cancelDocumentMove({ localId });
  expect(cancelled).toEqual({
    cancelled: true,
    restoredContainerId: drafts.id,
  });
  await expectLinkedIds(device, documentId, expectedBoth);
  device.setOnline(true);
  await device.idle();
  expect(device.failedLanes()).toEqual([]);
  await expectLinkedIds(device, documentId, expectedBoth);
  const pending = (
    await device.sdk.containerContents.documentQueries().listPendingWrites()
  ).filter((item) => item.localId === localId);
  expect(pending).toEqual([]);
}, 240_000);
