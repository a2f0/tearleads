import { afterEach, expect, test } from "bun:test";
import { bytesOf, readAttachmentText } from "../harness/attachments";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { documentWrite, type ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";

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
    const scene = await sharedNote();
    const { alice, bob, laptop, note: document, store, world } = scene;
    const root = world.root(alice);
    const reference = world.documentRef(document);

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
    const scene = await sharedNote();
    const { alice, archive, child, laptop, note: document, oldKey } = scene;
    const { world } = scene;
    const isWrite = documentWrite(document.documentId);
    const { history } = laptop.transport;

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
    await scene.store.setText("after the move");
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

// Alice takes a note out of Bob's reach and writes on, but the server never
// accepts the move. Until it does, Bob must not get what she writes.
for (const moved of ["note", "folder of the note"] as const) {
  test(
    `what is written after a move of the ${moved} waits for the move`,
    async () => {
      const scene = await sharedNote();
      const { alice, bob, laptop, note, store } = scene;
      const other = await scene.world.createDocument(alice, scene.shared, "v1");
      await expectAccess(scene.world, other);
      const otherStore = await readDocument(
        laptop,
        scene.world.documentRef(other),
      );
      if (!otherStore) throw new Error("expected Alice's other note");

      let refused = 0;
      let failing = true;
      const { history } = laptop.transport;
      const isMove = ({ method, path }: ObservedRequest) =>
        method === "POST" &&
        (path === `/containers/${scene.child.id}/move` ||
          path === `/documents/${note.documentId}/link`);
      laptop.transport.overrideResponses(isMove, () => {
        if (!failing) return null;
        refused += 1;
        return Response.json({ error: "Unavailable" }, { status: 503 });
      });
      const before = history.length;
      if (moved === "note") await moveNote(laptop, note, scene);
      else {
        const tree = await laptop.tree();
        await tree.moveContainer(scene.child.id, scene.archive.id);
      }
      await store.setText("private");
      store.attachFiles([
        { bytes: bytesOf("secret"), mimeType: "text/plain", name: "file.txt" },
      ]);
      await until(() => refused > 0, "the move to be refused");

      // Other notes go on.
      await otherStore.setText("v2");
      scene.world.model.edit(other.documentId, alice.userId, "v2");
      await until(
        async () =>
          (await readText(firstDevice(bob), scene.world.documentRef(other))) ===
          "v2",
        "Alice's other edit to reach Bob",
        10_000,
      );
      await store.setText("private, corrected");
      await until(() => refused > 2, "two more tries", 30_000);
      const isWrite = documentWrite(note.documentId);
      const sent = (exchange: ObservedRequest) =>
        isWrite(exchange) ||
        (exchange.method === "POST" && exchange.path.startsWith("/blobs"));
      expect(history.slice(before).filter(sent)).toEqual([]);
      const bobsNote = scene.world.documentRef(note);
      expect(await readText(firstDevice(bob), bobsNote)).toBe("before");

      failing = false;
      await until(() => history.slice(before).some(sent), "the edit", 90_000);
      const after = history.slice(before);
      const settled = after.findIndex(
        (exchange) => isMove(exchange) && exchange.status === 200,
      );
      expect(settled).toBeGreaterThanOrEqual(0);
      expect(settled).toBeLessThan(after.findIndex(sent));
      await laptop.idle();
      const write = history.slice(before).find(isWrite);
      expect(keyOfWrite(write?.body)).not.toEqual(scene.oldKey);

      const { model } = scene.world;
      if (moved === "note") {
        model.linkDocument(note.documentId, scene.archive.id);
        model.unlinkDocument(note.documentId, scene.child.id);
      } else model.moveContainer(scene.child.id, scene.archive.id);
      model.edit(note.documentId, alice.userId, "private, corrected");
      const phone = await scene.world.newDevice(alice);
      await expectAccess(scene.world, note);
      await expectAccess(scene.world, other);
      expect(
        await readAttachmentText(phone, scene.world, note, "file.txt"),
      ).toBe("secret");
      expectNoSecurityIncidents(scene.world);
    },
    TIMEOUT_MS,
  );
}

interface Scene {
  readonly world: World;
  readonly alice: User;
  readonly bob: User;
  readonly shared: Folder;
  readonly child: Folder;
  readonly archive: Folder;
  readonly laptop: Device;
  readonly note: SharedDocument;
  readonly store: NonNullable<Awaited<ReturnType<typeof readDocument>>>;
  /** The keys that Alice's last edit named before anything was moved. */
  readonly oldKey: readonly string[];
}

/** Alice's note "before" in Shared / Child, which Bob reads, and her Archive. */
async function sharedNote(): Promise<Scene> {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const root = world.root(alice);
  const archive = await world.createFolder(alice, root, "Archive");
  const shared = await world.createFolder(alice, root, "Shared");
  const child = await world.createFolder(alice, shared, "Child");
  const note = await world.createDocument(alice, child, "first");
  await world.shareWithUser(alice, shared, bob);
  await expectAccess(world, note);
  const laptop = firstDevice(alice);
  const store = await readDocument(laptop, world.documentRef(note));
  if (!store) throw new Error("expected Alice's note");
  await store.setText("before");
  world.model.edit(note.documentId, alice.userId, "before");
  await laptop.idle();
  await expectAccess(world, note);
  const isWrite = documentWrite(note.documentId);
  const oldKey = keyOfWrite(laptop.transport.history.findLast(isWrite)?.body);
  const folders = { archive, child, shared };
  return { alice, bob, laptop, note, oldKey, store, world, ...folders };
}

/** Moves the note into the Archive and does not wait for the server. */
async function moveNote(
  device: Device,
  note: SharedDocument,
  { archive, child }: Scene,
): Promise<void> {
  const moved = await device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(device, note),
      replaceLinkedContainers: true,
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: child.id,
      targetContainerId: archive.id,
    });
  expect(moved.note?.containerId).toBe(archive.id);
}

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
