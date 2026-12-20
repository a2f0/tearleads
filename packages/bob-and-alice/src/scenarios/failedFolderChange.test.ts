import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { documentWrite, type ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

// A folder change that fails is tried again after a pause that grows to a minute.
// Other folders must not wait for it, and nothing may go out under a key that the
// change has already replaced on the server.

const TIMEOUT_MS = 240_000;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const isFolderCreation = ({ method, path }: ObservedRequest) =>
  method === "POST" && path === "/containers/with-metadata-document";

function firstDevice(user: User): Device {
  const [device] = user.devices;
  if (!device) throw new Error("expected a registered device");
  return device;
}

test(
  "edits pass a folder that the server keeps refusing to create",
  async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    await world.addToOrganization(alice, bob);
    const root = world.root(alice);
    const shared = await world.createFolder(alice, root, "Shared");
    const document = await world.createDocument(alice, shared, "v1");
    await world.shareWithUser(alice, shared, bob);
    await expectAccess(world, document);
    const laptop = firstDevice(alice);
    const reference = world.documentRef(document);
    const store = await readDocument(laptop, reference);
    if (!store) throw new Error("expected Alice's note");

    let failing = true;
    let refused = 0;
    laptop.transport.overrideResponses(isFolderCreation, () => {
      if (!failing) return null;
      refused += 1;
      return Response.json({ error: "Unavailable" }, { status: 503 });
    });
    const planned = await (await laptop.tree()).createChild(root.id, "Planned");
    if (!planned) throw new Error("expected the folder on Alice's device");
    const localId = crypto.randomUUID();
    const note = laptop.sdk.documents.open({
      containerId: planned.id,
      localId,
    });
    await note.setText("in the new folder");
    await until(() => refused > 0, "the folder to be refused");

    await store.setText("v2 by Alice");
    world.model.edit(document.documentId, alice.userId, "v2 by Alice");
    await until(
      async () =>
        (await readText(firstDevice(bob), reference)) === "v2 by Alice",
      "Alice's edit to reach Bob",
      10_000,
    );
    await world.editDocument(bob, document, "v3 by Bob");
    await until(
      async () => (await readText(laptop, reference)) === "v3 by Bob",
      "Bob's edit to reach Alice",
      10_000,
    );
    expect(note.getSnapshot().documentId ?? null).toBeNull();

    failing = false;
    // Nothing is restarted: the next try comes within a minute.
    await until(
      () => Boolean(note.getSnapshot().documentId),
      "the folder and its note to be created",
      90_000,
    );
    await laptop.idle();
    const { documentId } = note.getSnapshot();
    if (!documentId) throw new Error("expected the new note's id");
    world.model.addContainer({ containerId: planned.id, parentId: root.id });
    world.model.addDocument(documentId, planned.id, "in the new folder");
    await world.newDevice(alice);
    await expectAccess(world, { containerId: planned.id, documentId });
    await expectAccess(world, document);
    expectNoSecurityIncidents(world);
  },
  TIMEOUT_MS,
);

// The folder leaves Bob's sight and gets a new key, but Alice's device takes the
// move for failed. Her next edit must not be stored under the key that Bob holds.
test(
  "an edit after a move whose answer was lost takes the new key",
  async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    await world.addToOrganization(alice, bob);
    const root = world.root(alice);
    const shared = await world.createFolder(alice, root, "Shared");
    const archive = await world.createFolder(alice, root, "Archive");
    const child = await world.createFolder(alice, shared, "Child");
    const document = await world.createDocument(alice, child, "before");
    await world.shareWithUser(alice, shared, bob);
    await expectAccess(world, document);
    const laptop = firstDevice(alice);
    const store = await readDocument(laptop, world.documentRef(document));
    if (!store) throw new Error("expected Alice's note");
    const isWrite = documentWrite(document.documentId);
    const { history } = laptop.transport;
    await store.setText("before the move");
    world.model.edit(document.documentId, alice.userId, "before the move");
    await laptop.idle();
    const oldKey = keyOfWrite(history.findLast(isWrite)?.body);

    const lost = laptop.transport.hold(
      "after-response",
      ({ method, path }) =>
        method === "POST" && path === `/containers/${child.id}/move`,
    );
    const tree = await laptop.tree();
    expect(await tree.moveContainer(child.id, archive.id)).not.toBeNull();
    expect((await lost.wait()).status).toBe(200);
    const moved = history.length;
    lost.drop();
    await store.setText("after the move");
    world.model.moveContainer(child.id, archive.id);
    world.model.edit(document.documentId, alice.userId, "after the move");

    const stored = () =>
      history.slice(moved).find((sent) => isWrite(sent) && sent.status === 200);
    await until(() => Boolean(stored()), "the edit to be stored", 30_000);
    expect(keyOfWrite(stored()?.body)).not.toEqual(oldKey);
    await laptop.idle();
    await world.newDevice(alice);
    await expectAccess(world, document);
    expectNoSecurityIncidents(world);
  },
  TIMEOUT_MS,
);

/** The keys that a write names: the folders' key targets behind its text. */
function keyOfWrite(body: unknown): readonly string[] {
  const { outgoingUpdates } = body as {
    outgoingUpdates?: readonly { writeHeader?: { targetHash?: string } }[];
  };
  const keys = (outgoingUpdates ?? []).map(
    ({ writeHeader }) => writeHeader?.targetHash ?? "",
  );
  if (keys.length === 0 || keys.includes("")) {
    throw new Error("expected a write that names its keys");
  }
  return [...new Set(keys)];
}
