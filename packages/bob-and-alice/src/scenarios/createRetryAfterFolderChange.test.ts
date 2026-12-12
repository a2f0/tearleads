import { afterEach, expect, test } from "bun:test";
import { World } from "../harness/world";
import {
  expectRetryConverged,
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
  const alice = await world.register("alice");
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

// A member creates a document in a folder shared with him, and the owner
// moves it somewhere he cannot read before his device retries. His device
// cannot adopt a document it may not read: the queued create says access was
// lost, as a held document's queued edit would, and it is no failed lane.
// When the owner moves the document back, the same create settles.
test("a create retried after its document left the author's reach waits for access and then settles", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const root = world.root(alice);
  const shared = await world.createFolder(alice, root, "Shared");
  const kept = await world.createFolder(alice, root, "Kept");
  await world.shareWithUser(alice, shared, bob);
  const [owner] = alice.devices;
  const [member] = bob.devices;
  if (!owner || !member) throw new Error("Expected original devices");
  await member.holdFolder(shared.id);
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

// The device does not record which folder its lost create targeted. If its
// own user moves the still-unsent document before the retry, the retry
// targets the new folder, the committed document was born in the old one,
// and the adoption refuses it as a create in another container on every
// pass. No peer is involved, and nothing the device does later recovers it.
test("gap: a create retried after its own device moved the unsent document is refused forever", async () => {
  world = await World.create();
  const { alice, archive, lost } = await lostCreateInDrafts(world);
  const note = (await lost.device.sdk.documents.list())?.rows.find(
    (row) => row.id === lost.localId,
  );
  if (!note) throw lost.device.failure("lost its unsent document");
  const moved = await lost.device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note,
      setLinkedContainerIdsForDocument: () => undefined,
      targetContainerId: archive.id,
    });
  expect(moved.note?.containerId).toBe(archive.id);
  await lost.device.idle();

  const { device, store } = await retryLostCreate(world, alice, lost);
  for (const pass of [1, 2]) {
    expect({
      documentId: store.getSnapshot().documentId,
      failedLanes: device.failedLanes(),
      pass,
    }).toEqual({
      documentId: null,
      failedLanes: [
        {
          key: `documents:${lost.localId}`,
          lastError:
            "Document create conflict belongs to another container or organization",
        },
      ],
      pass,
    });
    await store
      .requestRemoteSyncAndWait(new AbortController().signal)
      .catch(() => false);
    await device.idle();
  }
  expect((await queuedWrites(device, lost)).length).toBe(1);
}, 240_000);
