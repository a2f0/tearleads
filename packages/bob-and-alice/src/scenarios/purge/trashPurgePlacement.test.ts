import { expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
} from "../../harness/world";
import {
  committedLinks,
  moveDocument,
} from "../creates/createRetryAfterPeerChange.testUtils";
import {
  expectGone,
  HEAD_READ,
  openPhone,
  purged,
  requestsOf,
  shareThroughGroup,
  shownFolder,
  trashWorlds,
  withholdMoves,
} from "./trashPurgePlacement.testUtils";

const setUpTrash = trashWorlds();

type ContainerTree = Awaited<ReturnType<Device["tree"]>>;

function parentOf(tree: ContainerTree, { id }: Folder) {
  return tree.getSnapshot().nodes.find((node) => node.id === id)?.parentId;
}

/** A folder in the Trash, and a document that is both in it and in Home. */
async function setUpLinkedDocument() {
  const setup = await setUpTrash();
  const { alice, home, trash, world } = setup;
  const folder = await world.createFolder(alice, trash, "Folder");
  const document = await world.createDocument(alice, folder, "in two folders");
  await world.linkDocument(alice, document, home);
  return { ...setup, document, folder };
}

test("emptying Trash purges what is still in it and keeps what another device took out", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const restored = await world.createDocument(alice, trash, "restored");
  const doomed = await world.createDocument(alice, trash, "doomed");
  const phone = await openPhone(setup, [restored, doomed]);
  withholdMoves(phone);
  await moveDocument(world, laptop, restored, trash, home);
  expect(await shownFolder(phone, restored)).toBe(trash.id);

  const tree = await phone.tree();
  const emptied = await requestsOf(phone, () => tree.emptyTrash(trash.id));
  // Something stayed, so the Explorer does not report a full success.
  expect(emptied.result).toBe(false);
  expect(emptied.requests.sort()).toEqual(
    [HEAD_READ, HEAD_READ, purged(doomed)].sort(),
  );
  expect(await shownFolder(phone, restored)).toBe(home.id);
  for (const device of [phone, laptop]) {
    expect(await readText(device, world.documentRef(restored))).toBe(
      "restored",
    );
    await expectGone(device, doomed);
  }
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document deleted forever after another device took it out of Trash is kept", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, trash, "restored");
  const phone = await openPhone(setup, [document]);
  withholdMoves(phone);
  await moveDocument(world, laptop, document, trash, home);

  const note = await heldSummary(phone, document);
  const links = phone.sdk.containerContents.documentLinks();
  expect(await requestsOf(phone, () => links.purgeDocument({ note }))).toEqual({
    requests: [HEAD_READ],
    result: null,
  });
  expect(await shownFolder(phone, document)).toBe(home.id);
  expect(await readText(laptop, world.documentRef(document))).toBe("restored");
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document moved to where the user may not read it does not stop the rest", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, world } = setup;
  const { device: phone, folder } = await shareThroughGroup(setup);
  const ids: [localId: string, document: SharedDocument][] = [];
  for (const text of ["one", "two"]) {
    const document = await world.createDocument(alice, folder, text);
    await phone.holdFolder(folder.id);
    expect(await readText(phone, world.documentRef(document))).toBe(text);
    ids.push([(await heldSummary(phone, document)).id, document]);
  }
  // The phone deletes in this order, so the hidden one comes first.
  ids.sort(([a], [b]) => (a < b ? -1 : 1));
  const [hidden, doomed] = ids.map(([, document]) => document);
  if (!hidden || !doomed) throw new Error("Expected two documents");
  const kept = await readText(laptop, world.documentRef(hidden));
  await phone.idle();
  withholdMoves(phone);
  await moveDocument(world, laptop, hidden, folder, home);

  const tree = await phone.tree();
  const { requests, result } = await requestsOf(phone, () =>
    tree.purgeContainer(folder.id),
  );
  expect(result).toBe(false);
  expect(requests).toContain(purged(doomed));
  for (const device of [phone, laptop]) await expectGone(device, doomed);
  expect(kept).not.toBeNull();
  expect(await readText(laptop, world.documentRef(hidden))).toBe(kept);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a folder that another device restored keeps its documents", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const outer = await world.createFolder(alice, trash, "Outer");
  const inner = await world.createFolder(alice, outer, "Inner");
  const document = await world.createDocument(alice, inner, "restored");
  // Inner is still in Outer; only its Trash further up is gone. Each attempt has a
  // phone of its own, since the first head that a phone reads shows it Outer in Home.
  const attempts = [];
  for (const purge of [
    (tree: ContainerTree) => tree.purgeContainer(inner.id),
    (tree: ContainerTree) => tree.purgeContainer(outer.id),
    (tree: ContainerTree) => tree.emptyTrash(trash.id),
  ]) {
    const phone = await openPhone(setup, [document]);
    attempts.push({ phone, purge, release: withholdMoves(phone) });
  }
  await world.moveFolder(alice, outer, home);

  for (const { phone, purge, release } of attempts) {
    const tree = await phone.tree();
    expect(parentOf(tree, outer)).toBe(trash.id);
    expect(await requestsOf(phone, () => purge(tree))).toEqual({
      requests: [HEAD_READ],
      result: false,
    });
    expect(parentOf(tree, outer)).toBe(home.id);
    release();
    expect(await readText(phone, world.documentRef(document))).toBe("restored");
  }
  expect(await readText(laptop, world.documentRef(document))).toBe("restored");
  expectNoSecurityIncidents(world);
}, 240_000);

test("an empty folder that another device restored is not deleted", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const folder = await world.createFolder(alice, trash, "Restored");
  const inner = await world.createFolder(alice, folder, "Inner");
  const attempts = [];
  for (const purge of [
    (tree: ContainerTree) => tree.purgeContainer(folder.id),
    (tree: ContainerTree) => tree.emptyTrash(trash.id),
  ]) {
    const phone = await openPhone(setup, []);
    await phone.holdFolder(inner.id);
    withholdMoves(phone);
    attempts.push({ phone, purge });
  }
  await world.moveFolder(alice, folder, home);

  for (const { phone, purge } of attempts) {
    const tree = await phone.tree();
    expect(parentOf(tree, folder)).toBe(trash.id);
    expect(await purge(tree)).toBe(false);
  }
  const laptopTree = await laptop.tree();
  expect(await laptopTree.refresh()).toBe(true);
  expect(parentOf(laptopTree, folder)).toBe(home.id);
  // The API would delete Inner: it is still below the folder selected here.
  expect(parentOf(laptopTree, inner)).toBe(folder.id);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document taken out of a folder that is gone does not stop the rest", async () => {
  const setup = await setUpLinkedDocument();
  const { alice, document: inBoth, folder, home, laptop, trash, world } = setup;
  const loose = await world.createDocument(alice, trash, "loose");
  const phone = await openPhone(setup, [inBoth, loose]);
  withholdMoves(phone);
  expect(await (await laptop.tree()).purgeContainer(folder.id)).toBe(true);

  const { requests } = await requestsOf(phone, async () =>
    (await phone.tree()).emptyTrash(trash.id),
  );
  expect(requests).toContain(purged(loose));
  expect(await shownFolder(phone, inBoth)).toBe(home.id);
  expect(await committedLinks(laptop, inBoth)).toEqual([home.id]);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a folder restored while a document is being unlinked from it keeps the document", async () => {
  const setup = await setUpLinkedDocument();
  const { alice, document, folder, home, laptop, trash, world } = setup;
  const phone = await openPhone(setup, [document]);
  withholdMoves(phone);
  const tree = await phone.tree();
  const unlink = phone.transport.hold("before-request", ({ path }) =>
    path.endsWith("/unlink"),
  );
  const emptied = requestsOf(phone, () => tree.emptyTrash(trash.id));
  await unlink.wait();
  await world.moveFolder(alice, folder, home);
  unlink.release();

  // The refused unlink is not signed again for the folder's new place.
  const { requests, result } = await emptied;
  expect(result).toBe(false);
  expect(requests.filter((request) => !request.endsWith("query 200"))).toEqual([
    `POST /documents/${document.documentId}/unlink 409`,
  ]);
  expect(await committedLinks(laptop, document)).toEqual(
    [folder.id, home.id].sort(),
  );
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document kept while it has an unsent edit still sends it", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, trash, "restored");
  const phone = await openPhone(setup, [document]);
  const release = withholdMoves(phone);
  const store = await readDocument(phone, world.documentRef(document));
  if (!store) throw phone.failure("cannot open the document");
  await store.setText("edited on the phone");
  await moveDocument(world, laptop, document, trash, home);

  expect(await (await phone.tree()).emptyTrash(trash.id)).toBe(false);
  expect(store.getSnapshot().text).toBe("edited on the phone");
  release();
  await until(
    async () =>
      (await readText(phone, world.documentRef(document))) !== null &&
      (await readText(laptop, world.documentRef(document))) ===
        "edited on the phone",
    "the laptop to receive the kept edit",
  );
  expect(await shownFolder(phone, document)).toBe(home.id);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document purged along with its folder leaves a device that only syncs", async () => {
  const setup = await setUpTrash();
  const { alice, laptop, trash, world } = setup;
  const folder = await world.createFolder(alice, trash, "Folder");
  const document = await world.createDocument(alice, folder, "in a folder");
  const phone = await openPhone(setup, [document]);
  expect(await (await laptop.tree()).emptyTrash(trash.id)).toBe(true);

  // The server has no folder left to serve; the proof brings its signed path.
  await expectGone(phone, document);
  expectNoSecurityIncidents(world);
}, 240_000);

test("emptying Trash after another device did so needs its signed proofs", async () => {
  const setup = await setUpTrash();
  const { alice, laptop, trash, world } = setup;
  const folder = await world.createFolder(alice, trash, "Folder");
  const inFolder = await world.createDocument(alice, folder, "in a folder");
  const loose = await world.createDocument(alice, trash, "loose");
  const phone = await openPhone(setup, [inFolder, loose]);
  withholdMoves(phone);
  const emptied = await requestsOf(laptop, async () =>
    (await laptop.tree()).emptyTrash(trash.id),
  );
  // One read and one change for each document, and one change for each folder.
  expect(emptied.result).toBe(true);
  expect(emptied.requests.sort()).toEqual(
    [
      HEAD_READ,
      HEAD_READ,
      purged(inFolder),
      purged(loose),
      `POST /containers/${folder.id}/delete 200`,
    ].sort(),
  );

  let proofs = false;
  phone.transport.overrideResponses(
    ({ method, path }) =>
      !proofs && method === "GET" && path.endsWith("/purge"),
    () => Response.json({ error: "Not found" }, { status: 404 }),
  );
  const tree = await phone.tree();
  expect(await tree.emptyTrash(trash.id)).toBe(false);
  for (const document of [inFolder, loose]) {
    expect(await shownFolder(phone, document)).not.toBeNull();
  }
  proofs = true;
  expect(await tree.emptyTrash(trash.id)).toBe(true);
  for (const document of [inFolder, loose]) await expectGone(phone, document);
  expectNoSecurityIncidents(world);
}, 240_000);
