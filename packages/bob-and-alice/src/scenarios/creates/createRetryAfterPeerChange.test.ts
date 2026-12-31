import { afterEach, expect, test } from "bun:test";
import { World } from "../../harness/world";
import {
  createTrash,
  expectRetryConverged,
  holdDocument,
  lostCreateInDrafts,
  moveDocument,
  retryLostCreate,
} from "./createRetryAfterPeerChange.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Alice's first device creates a document in Drafts, loses the committed
 * response and queues an edit behind the create it still believes is unsent.
 * Her second device is the peer that changes the document next.
 */
async function lostCreateWithPeer(current: World, seedOnly = false) {
  const created = await lostCreateInDrafts(current, seedOnly);
  return { ...created, peer: await current.newDevice(created.alice) };
}

// A document id is derived from its local id, so a create whose response was
// lost is retried under the same id and adopts the document the API already
// holds. Nothing changed meanwhile: the document is still where it was born.
test("a create retried after a lost response adopts the committed document", async () => {
  world = await World.create();
  const { alice, drafts, lost } = await lostCreateWithPeer(world);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [drafts]);
}, 240_000);

// The adoption proves the document is this user's own create from its birth,
// not from where it is now: another honest device may have moved it.
test("a create retried after a peer moved the document settles in the new folder", async () => {
  world = await World.create();
  const { alice, archive, drafts, lost, peer } =
    await lostCreateWithPeer(world);
  await moveDocument(world, peer, lost.document, drafts, archive);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [archive]);
}, 240_000);

// The retrying device's tree may list the document in its new folder before
// the retry proves the document its own. Discovery cannot bind a pending
// create to it, so it keeps that listing staged, and the listing becomes due
// when the record takes its id. Nothing else would place the record when the
// create committed its only update as its seed: the retry then has nothing
// new to send, and the adopted record's sync publishes nothing.
test.each([
  ["an edit queued behind it", false],
  ["only its committed seed", true],
] as const)(
  "a create with %s retried after its device listed the moved document settles in the new folder",
  async (_queued, seedOnly) => {
    world = await World.create();
    const { alice, archive, drafts, lost, peer } = await lostCreateWithPeer(
      world,
      seedOnly,
    );
    await moveDocument(world, peer, lost.document, drafts, archive);

    const { device } = await retryLostCreate(world, alice, lost, [
      drafts,
      archive,
    ]);
    await expectRetryConverged(world, alice, lost, device, [archive]);
  },
  240_000,
);

// The listing that names the document also says that somebody edited it. It
// cannot bind the pending create, so the adoption itself has to read the
// document: the retry has nothing of its own to send here.
test("a seeded create retried after a peer edited the document shows that edit", async () => {
  world = await World.create();
  const { alice, drafts, lost, peer } = await lostCreateWithPeer(world, true);
  await world.editDocument(alice, lost.document, "edited meanwhile", peer);

  const { device, store } = await retryLostCreate(world, alice, lost, [drafts]);
  expect(store.getSnapshot().text).toBe("edited meanwhile");
  await expectRetryConverged(world, alice, lost, device, [drafts]);
}, 240_000);

// A device-first host lists folders in the background. The record taking
// its id wakes the reconciler for the lanes whose listings it released, so
// the document is placed without waiting for a later hint, pass or restart.
test("a seeded create retried under a background reconciler is placed without another listing", async () => {
  world = await World.create();
  const { alice, archive, drafts, lost, peer } = await lostCreateWithPeer(
    world,
    true,
  );
  await moveDocument(world, peer, lost.document, drafts, archive);

  const { device } = await retryLostCreate(world, alice, lost, [archive], true);
  await expectRetryConverged(world, alice, lost, device, [archive], true);
}, 240_000);

// Deleting a document moves it to the organization's Trash.
test("a create retried after a peer deleted the document settles in Trash", async () => {
  world = await World.create();
  const { alice, drafts, lost, peer } = await lostCreateWithPeer(world);
  const trash = await createTrash(world, alice, peer);
  await moveDocument(world, peer, lost.document, drafts, trash);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [trash]);
}, 240_000);

test("a create retried after a peer linked the document into a second folder settles in both", async () => {
  world = await World.create();
  const { alice, archive, drafts, lost, peer } =
    await lostCreateWithPeer(world);
  await holdDocument(world, peer, lost.document, [archive]);
  await world.linkDocument(alice, lost.document, archive, peer);

  const { device } = await retryLostCreate(world, alice, lost);
  await expectRetryConverged(world, alice, lost, device, [drafts, archive]);
}, 240_000);
