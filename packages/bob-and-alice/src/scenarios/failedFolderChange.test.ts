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
  primary,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";

// A folder change that fails is tried again after exponential backoff (capped
// at 1 s here via `fastLaneBackoff`). Other folders must not wait for it, and
// nothing may go out under a key that the change has already replaced.

const TIMEOUT_MS = 240_000;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const isFolderCreation = ({ method, path }: ObservedRequest) =>
  method === "POST" && path === "/containers/with-metadata-document";

test(
  "edits pass a folder that the server keeps refusing to create",
  async () => {
    const scene = await sharedNote(false);
    const { alice, bob, laptop, note: document, store, world } = scene;
    const root = world.root(alice);
    const reference = world.documentRef(document);

    const creation = refuse(laptop, isFolderCreation, 503);
    const planned = await (await laptop.tree()).createChild(root.id, "Planned");
    if (!planned) throw new Error("expected the folder on Alice's device");
    const localId = crypto.randomUUID();
    const note = laptop.sdk.documents.open({
      containerId: planned.id,
      localId,
    });
    await note.setText("in the new folder");
    await until(() => creation.count > 0, "the folder to be refused");

    await store.setText("v2 by Alice");
    world.model.edit(document.documentId, alice.userId, "v2 by Alice");
    await until(
      async () => (await readText(primary(bob), reference)) === "v2 by Alice",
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

    creation.active = false;
    // Nothing is restarted: the next try comes after backoff.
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
    scene.world.model.moveContainer(child.id, archive.id);
    scene.world.model.edit(document.documentId, alice.userId, "after the move");

    const stored = () =>
      history.slice(moved).find((sent) => isWrite(sent) && sent.status === 200);
    await until(() => Boolean(stored()), "the edit to be stored", 30_000);
    expect(keyOfWrite(stored()?.body)).not.toEqual(oldKey);
    await laptop.idle();
    await scene.world.newDevice(alice);
    await expectAccess(scene.world, document);
    expectNoSecurityIncidents(scene.world);
  },
  TIMEOUT_MS,
);

// Alice takes a note out of Bob's reach and writes on, waiting for the move.
// The 402 payment-pause variant is covered in Rust (`tests_refused_then_failed.rs`).
for (const [moved, refusal] of [
  ["note", 503],
  ["folder of the note", 503],
] as const) {
  test(
    `what is written after a move of the ${moved} waits for the move (${refusal})`,
    async () => {
      const scene = await sharedNote();
      const { alice, bob, laptop, note, store } = scene;
      const other = await noteInShared(scene);

      const { history } = laptop.transport;
      const isMove = ({ method, path }: ObservedRequest) =>
        method === "POST" &&
        (path === `/containers/${scene.child.id}/move` ||
          path === `/documents/${note.documentId}/link`);
      const move = refuse(laptop, isMove, refusal);
      const before = history.length;
      if (moved === "note") {
        await moveNote(laptop, note, scene.child, scene.archive);
      } else {
        const tree = await laptop.tree();
        await tree.moveContainer(scene.child.id, scene.archive.id);
      }
      await store.setText("private");
      store.attachFiles([
        { bytes: bytesOf("secret"), mimeType: "text/plain", name: "file.txt" },
      ]);
      await until(() => move.count > 0, "the move to be refused");

      await other.editReachesBob();
      await store.setText("private, corrected");
      const tries = move.count;
      await until(() => move.count >= tries + 2, "two more tries", 30_000);
      const isWrite = documentWrite(note.documentId);
      const sent = (exchange: ObservedRequest) =>
        isWrite(exchange) ||
        (exchange.method === "POST" && exchange.path.startsWith("/blobs"));
      expect(history.slice(before).filter(sent)).toEqual([]);
      const bobsNote = scene.world.documentRef(note);
      expect(await readText(primary(bob), bobsNote)).toBe("before");

      move.active = false;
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
      await expectAccess(scene.world, other.note);
      expect(
        await readAttachmentText(phone, scene.world, note, "file.txt"),
      ).toBe("secret");
      expectNoSecurityIncidents(scene.world);
    },
    TIMEOUT_MS,
  );
}

// Alice takes a note out of Bob's reach and writes on. The server refuses the move for
// good, so her device shows the note in Child again. Bob must not get what she wrote
// before she has seen that and ended the move.
for (const end of ["cancels the move", "moves it elsewhere"] as const) {
  test(
    `what is written for a refused folder waits until its user ${end}`,
    async () => {
      const scene = await sharedNote();
      const { alice, archive, bob, child, laptop, note, store, world } = scene;
      const other = await noteInShared(scene);
      const drafts = await world.createFolder(
        alice,
        world.root(alice),
        "Drafts",
      );
      await laptop.idle();

      const { history } = laptop.transport;
      const move = refuse(
        laptop,
        ({ method, path }) =>
          method === "POST" && path === `/documents/${note.documentId}/link`,
        403,
      );
      const before = history.length;
      await moveNote(laptop, note, child, archive);
      await store.setText("private");
      store.attachFiles([
        { bytes: bytesOf("secret"), mimeType: "text/plain", name: "file.txt" },
      ]);
      await until(
        async () =>
          move.count > 0 &&
          (await heldSummary(laptop, note)).containerId === child.id,
        "the note to be back in its folder",
      );
      await store.setText("private, corrected");
      await other.editReachesBob();

      const isWrite = documentWrite(note.documentId);
      const sent = () =>
        history
          .slice(before)
          .filter(
            (each) =>
              isWrite(each) ||
              (each.method === "POST" && each.path.startsWith("/blobs")),
          );
      expect(sent()).toEqual([]);
      const bobsNote = world.documentRef(note);
      expect(await readText(primary(bob), bobsNote)).toBe("before");
      const { id: localId } = await heldSummary(laptop, note);
      const contents = laptop.sdk.containerContents;
      expect(
        await contents.documentQueries().loadDocumentSyncState(localId),
      ).toMatchObject({
        refusedMove: { returnContainerId: child.id },
        status: "blocked",
      });

      if (end === "cancels the move") {
        const links = contents.documentLinks();
        const { cancelled } = await links.cancelDocumentMove({ localId });
        expect(cancelled).toBe(true);
      } else {
        move.active = false;
        await moveNote(laptop, note, child, drafts);
        world.model.linkDocument(note.documentId, drafts.id);
        world.model.unlinkDocument(note.documentId, child.id);
      }
      // Nothing else is done to wake the device.
      await until(
        () => history.slice(before).some(isWrite),
        "the edit",
        15_000,
      );
      await laptop.idle();

      const staysShared = end === "cancels the move";
      const keys = sent()
        .filter(isWrite)
        .map(({ body }) => keyOfWrite(body));
      for (const key of keys) {
        if (staysShared) expect(key).toEqual(scene.oldKey);
        else expect(key).not.toEqual(scene.oldKey);
      }
      world.model.edit(note.documentId, alice.userId, "private, corrected");
      const bobReads = world.model.canRead(bob.userId, note.documentId);
      expect(bobReads).toBe(staysShared);
      const phone = await world.newDevice(alice);
      await expectAccess(world, note);
      await expectAccess(world, other.note);
      expect(await readAttachmentText(phone, world, note, "file.txt")).toBe(
        "secret",
      );
      expectNoSecurityIncidents(world);
    },
    TIMEOUT_MS,
  );
}

// Alice takes Child out of Bob's reach. The server has not moved it yet, so what she
// puts into it meanwhile would still be his to read: a folder, a folder in that one,
// and a note.
for (const end of ["cancelled", "accepted"] as const) {
  test(
    `what is put into a folder waits until the folder's move is ${end}`,
    async () => {
      const scene = await sharedNote(false);
      const { alice, archive, bob, child, laptop, world } = scene;
      const { history } = laptop.transport;
      const bobsDevice = primary(bob);
      const drafts = await world.createFolder(
        alice,
        world.root(alice),
        "Draft",
      );
      const draft = await world.createDocument(alice, drafts, "in a folder");
      const loose = await world.createDocument(alice, archive, "on its own");
      const other = await noteInShared(scene);
      const isPost = (path: string) => (sent: ObservedRequest) =>
        sent.method === "POST" && sent.path === path;
      const isMove = isPost(`/containers/${child.id}/move`);
      const changes = [
        isPost(`/containers/${drafts.id}/move`),
        isFolderCreation,
        isPost(`/documents/${loose.documentId}/link`),
      ];

      const move = refuse(laptop, isMove, end === "cancelled" ? 403 : 503);
      const before = history.length;
      const tree = await laptop.tree();
      await tree.moveContainer(child.id, archive.id);
      await until(() => move.count > 0, "the move to be refused");
      await tree.moveContainer(drafts.id, child.id);
      const inner = await tree.createChild(drafts.id, "Inner");
      if (!inner) throw new Error("expected the folder on Alice's device");
      await moveNote(laptop, loose, archive, child);

      await other.editReachesBob();
      const sent = () => history.slice(before);
      const taken = (matches: (sent: ObservedRequest) => boolean) =>
        sent().findIndex((each) => matches(each) && (each.status ?? 500) < 300);
      for (const change of changes) expect(sent().some(change)).toBe(false);
      for (const { containerId, documentId } of [
        { ...draft, containerId: drafts.id },
        { ...loose, containerId: child.id },
      ]) {
        const inChild = { containerIds: [containerId], documentId };
        expect(await readText(bobsDevice, inChild)).toBeNull();
      }

      // Nothing else is done to wake the device.
      if (end === "cancelled") {
        expect(await tree.cancelContainerMove(child.id)).toBe(true);
      } else {
        move.active = false;
        world.model.moveContainer(child.id, archive.id);
      }
      await until(
        () => changes.every((change) => taken(change) >= 0),
        "all that was put into the folder",
        end === "cancelled" ? 15_000 : 90_000,
      );
      const order = [...(end === "accepted" ? [isMove] : []), ...changes];
      const places = order.map(taken);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      await laptop.idle();

      world.model.moveContainer(drafts.id, child.id);
      world.model.addContainer({ containerId: inner.id, parentId: drafts.id });
      world.model.linkDocument(loose.documentId, child.id);
      world.model.unlinkDocument(loose.documentId, archive.id);
      for (const { documentId } of [draft, loose]) {
        const bobReads = world.model.canRead(bob.userId, documentId);
        expect(bobReads).toBe(end === "cancelled");
      }
      await world.newDevice(alice);
      for (const note of [scene.note, draft, loose, other.note]) {
        await expectAccess(world, note);
      }
      expectNoSecurityIncidents(world);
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
}

type SceneWithOldKey = Scene & { readonly oldKey: readonly string[] };

/** Alice's note in Shared/Child (writes "before" + oldKey when true). */
async function sharedNote(needBeforeEdit?: true): Promise<SceneWithOldKey>;
async function sharedNote(needBeforeEdit: false): Promise<Scene>;
async function sharedNote(
  needBeforeEdit = true,
): Promise<Scene | SceneWithOldKey> {
  world = await World.create({ fastLaneBackoff: true });
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const archive = await world.createFolder(alice, world.root(alice), "Archive");
  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const child = await world.createFolder(alice, shared, "Child");
  const note = await world.createDocument(alice, child, "first");
  await world.shareWithUser(alice, shared, bob);
  const laptop = primary(alice);
  const store = await readDocument(laptop, world.documentRef(note));
  if (!store) throw new Error("expected Alice's note");
  const folders = { archive, child, shared };
  const base: Scene = { alice, bob, laptop, note, store, world, ...folders };
  if (!needBeforeEdit) {
    await expectAccess(world, note);
    return base;
  }
  await store.setText("before");
  world.model.edit(note.documentId, alice.userId, "before");
  await laptop.idle();
  const isWrite = documentWrite(note.documentId);
  const oldKey = keyOfWrite(laptop.transport.history.findLast(isWrite)?.body);
  await expectAccess(world, note);
  return { ...base, oldKey };
}

/** A second note in Shared, whose edit must not wait for a change of Child. */
async function noteInShared({ alice, bob, laptop, shared, world }: Scene) {
  const note = await world.createDocument(alice, shared, "v1");
  await expectAccess(world, note);
  const reference = world.documentRef(note);
  const store = await readDocument(laptop, reference);
  if (!store) throw new Error("expected Alice's other note");
  const editReachesBob = async () => {
    await store.setText("v2");
    world.model.edit(note.documentId, alice.userId, "v2");
    await until(
      async () => (await readText(primary(bob), reference)) === "v2",
      "Alice's other edit to reach Bob",
      10_000,
    );
  };
  return { editReachesBob, note };
}

/** Moves the note and does not wait for the server. */
async function moveNote(
  device: Device,
  note: SharedDocument,
  from: Folder,
  to: Folder,
): Promise<void> {
  const moved = await device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(device, note),
      replaceLinkedContainers: true,
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: from.id,
      targetContainerId: to.id,
    });
  expect(moved.note?.containerId).toBe(to.id);
}

/** Answers the matching requests with `status` for as long as it is active. */
function refuse(
  device: Device,
  matches: (sent: ObservedRequest) => boolean,
  status: number,
) {
  const refusal = { active: true, count: 0 };
  device.transport.overrideResponses(matches, () => {
    if (!refusal.active) return null;
    refusal.count += 1;
    return Response.json({ error: "Refused" }, { status });
  });
  return refusal;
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
