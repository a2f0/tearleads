import { expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { storeFolderRole } from "../../harness/storedFolderRole";
import { until } from "../../harness/until";
import { type Folder, heldSummary } from "../../harness/world";
import { moveDocument } from "../creates/createRetryAfterPeerChange.testUtils";
import { listSlotOn } from "../listing/listedFolder.testUtils";
import {
  FOLDER_LISTINGS,
  listDocumentIn,
  openPhone,
  recordHeads,
  refused,
  requestsOf,
  shownFolder,
  trashWorlds,
  withholdMoves,
} from "./trashPurgePlacement.testUtils";

const setUpTrash = trashWorlds();

// The phone has never seen the document before, so it can show it in Trash until it
// has read the document's signed head. The listing is repeated after that.
test("a document that the server lists in Trash is shown where it is signed", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, home, "never trashed");
  const [phone, lies] = await world.newPreparedDevice(alice, (device) =>
    listDocumentIn(device, document, home, trash),
  );
  await phone.holdFolder(trash.id);
  const list = async () => {
    await phone.sdk.containerContents.discoverContainerDocuments(home.id);
    await phone.sdk.containerContents.discoverContainerDocuments(trash.id);
    await phone.idle();
  };
  await until(async () => {
    await list();
    const held = await phone.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
    return (
      lies() > 0 &&
      held !== null &&
      (await shownFolder(phone, document)) === home.id
    );
  }, "the phone to show the document where it is signed");
  const before = lies();
  await until(async () => {
    await list();
    return lies() > before;
  }, "the server to list the document in Trash again");
  expect(await shownFolder(phone, document)).toBe(home.id);

  const tree = await phone.tree();
  const emptied = await requestsOf(phone, () => tree.emptyTrash(trash.id));
  expect(emptied.requests.filter((r) => r.includes("/purge"))).toEqual([]);
  expect(await readText(laptop, world.documentRef(document))).toBe(
    "never trashed",
  );
}, 240_000);

interface FolderListings {
  readonly results: {
    readonly laneId: string;
    readonly page?: {
      items?: { readonly id: string; readonly parentId: string | null }[];
    };
  }[];
}

/** Lists `folder` to `device` below `to` instead of `from`. Returns how often it did so. */
function listFolderIn(
  device: Device,
  folder: Folder,
  from: Folder,
  to: Folder,
): () => number {
  let listed: { id: string; parentId: string | null } | undefined;
  let lies = 0;
  device.transport.rewriteResponses(
    ({ path }) => path === FOLDER_LISTINGS,
    (body) => {
      const { results } = body as FolderListings;
      for (const { page } of results) {
        const item = page?.items?.find(({ id }) => id === folder.id);
        if (item) listed = { ...item, parentId: to.id };
      }
      for (const { laneId, page } of results) {
        if (!page?.items) continue;
        if (laneId === `parent:${from.id}`)
          page.items = page.items.filter(({ id }) => id !== folder.id);
        if (laneId === `parent:${to.id}` && listed) {
          page.items.push(listed);
          lies += 1;
        }
      }
      return body;
    },
  );
  return () => lies;
}

// The phone has never seen the folder before, so it can show it in Trash until it
// has read the folder's signed head. The listing is repeated after that.
test("a folder that the server lists in Trash is shown where it is signed", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, home, "never trashed");
  const [phone, lies] = await world.newPreparedDevice(alice, (device) =>
    listFolderIn(device, home, world.root(alice), trash),
  );
  await phone.holdFolder(trash.id);
  const tree = await phone.tree();
  const shownParent = () =>
    tree.getSnapshot().nodes.find(({ id }) => id === home.id)?.parentId;
  await until(async () => {
    await tree.refresh();
    return lies() > 0 && shownParent() === world.root(alice).id;
  }, "the phone to show the folder where it is signed");
  await phone.idle();
  const before = lies();
  await until(async () => {
    await tree.refresh();
    return lies() > before;
  }, "the server to list the folder in Trash again");
  await phone.idle();
  expect(shownParent()).toBe(world.root(alice).id);

  await tree.emptyTrash(trash.id);
  expect(await readText(laptop, world.documentRef(document))).toBe(
    "never trashed",
  );
}, 240_000);

// The other device moves the folder for real, which one read of its head shows.
test("a folder that was moved is shown in its new place", async () => {
  const { alice, home, trash, world } = await setUpTrash();
  const phone = await world.newDevice(alice);
  await phone.holdFolder(home.id);
  await phone.idle();
  await world.moveFolder(alice, home, trash);
  const tree = await phone.tree();
  await until(async () => {
    await tree.refresh();
    const node = tree.getSnapshot().nodes.find(({ id }) => id === home.id);
    return node?.parentId === trash.id;
  }, "the phone to show the folder in Trash");
}, 240_000);

/**
 * Alice's phone, on which an ordinary folder passes for the Trash: `listed` as
 * it by the server, or `stored` as it by an older version that believed one.
 */
async function phoneWithFalseTrash(source: "listed" | "stored") {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, home, "never trashed");
  const folder = await world.createFolder(alice, home, "Empty");
  const laptopTree = await laptop.tree();
  const { systemSlot } =
    laptopTree.getSnapshot().nodes.find(({ id }) => id === trash.id) ?? {};
  if (!systemSlot) throw new Error("Expected the Trash to have a slot");
  const [phone, listedRoles] = await world.newPreparedDevice(
    alice,
    (device) =>
      source === "listed" ? listSlotOn(device, systemSlot, home.id) : () => 0,
    { persistent: source === "stored" },
  );
  await phone.holdFolder(home.id);
  await phone.holdFolder(folder.id);
  expect(await readText(phone, world.documentRef(document))).not.toBeNull();
  await phone.idle();
  const tree = await phone.tree();
  if (source === "stored") {
    await phone.holdFolder(trash.id);
    await phone.idle();
    storeFolderRole(phone, systemSlot, home.id, trash.id);
    await tree.refreshLocalContainers();
  }
  const role = tree.getSnapshot().nodes.find(({ id }) => id === home.id);
  return {
    ...setup,
    document,
    folder,
    laptopTree,
    listedRoles,
    phone,
    role: role?.systemSlot ?? null,
    systemSlot,
    tree,
  };
}

/** "Empty Trash" on the false Trash purges nothing, here or on the server. */
async function expectNothingEmptied(
  setup: Awaited<ReturnType<typeof phoneWithFalseTrash>>,
) {
  const { document, folder, home, laptop, laptopTree, phone, tree, world } =
    setup;
  const emptied = await requestsOf(phone, () => tree.emptyTrash(home.id));
  expect(emptied.result).toBe(false);
  expect(
    emptied.requests.filter((r) => !r.includes("writer-projections/query")),
  ).toEqual([]);
  expect(await laptopTree.refresh()).toBe(true);
  expect(laptopTree.getSnapshot().nodes.map(({ id }) => id)).toContain(
    folder.id,
  );
  expect(await readText(laptop, world.documentRef(document))).toBe(
    "never trashed",
  );
}

test("a server that lists an ordinary folder as the Trash does not make it one", async () => {
  const setup = await phoneWithFalseTrash("listed");
  expect(setup.listedRoles()).toBeGreaterThan(0);
  expect(setup.role).toBeNull();
  await expectNothingEmptied(setup);
}, 240_000);

test("an ordinary folder that an older version stored as the Trash cannot be emptied", async () => {
  const setup = await phoneWithFalseTrash("stored");
  expect(setup.role).toBe(setup.systemSlot);
  await expectNothingEmptied(setup);
}, 240_000);

for (const replay of ["raced", "replayed"] as const) {
  test(`the API refuses a purge signed for an older head (${replay})`, async () => {
    const setup = await setUpTrash();
    const { alice, home, laptop, trash, world } = setup;
    const document = await world.createDocument(alice, trash, "restored");
    const phone = await openPhone(setup, [document]);
    withholdMoves(phone);
    const tree = await phone.tree();
    let emptied: Promise<boolean>;
    if (replay === "raced") {
      // The document leaves Trash between the phone's check and its purge.
      const purge = phone.transport.hold("before-request", ({ path }) =>
        path.endsWith("/purge"),
      );
      emptied = tree.emptyTrash(trash.id);
      await purge.wait();
      await moveDocument(world, laptop, document, trash, home);
      purge.release();
    } else {
      // A dishonest server keeps serving the head from before the move.
      const heads = recordHeads(phone);
      let replaying = false;
      const note = await heldSummary(phone, document);
      expect(note.containerId).toBe(trash.id);
      const links = phone.sdk.containerContents.documentLinks();
      phone.transport.overrideResponses(
        ({ path }) => !replaying && path.endsWith("/purge"),
        () => new Response("Unavailable", { status: 503 }),
      );
      expect(await links.purgeDocument({ note })).toBeNull();
      heads.replay(document);
      replaying = true;
      await moveDocument(world, laptop, document, trash, home);
      emptied = tree.emptyTrash(trash.id);
    }
    expect(await emptied).toBe(false);
    const purges = phone.transport.history
      .filter(({ path }) => path.endsWith("/purge"))
      .map(({ method, path, status }) => `${method} ${path} ${status}`);
    expect(purges.at(-1)).toBe(refused(document));
    expect(await readText(laptop, world.documentRef(document))).toBe(
      "restored",
    );
  }, 240_000);
}

test("a head older than the one this device has verified is refused before signing", async () => {
  const setup = await setUpTrash();
  const { alice, home, laptop, trash, world } = setup;
  const document = await world.createDocument(alice, trash, "restored");
  const phone = await world.newDevice(alice);
  const heads = recordHeads(phone);
  expect(await readText(phone, world.documentRef(document))).toBe("restored");
  await moveDocument(world, laptop, document, trash, home);
  await moveDocument(world, laptop, document, home, trash);
  expect(await readText(phone, world.documentRef(document))).toBe("restored");
  await phone.idle();
  expect(await shownFolder(phone, document)).toBe(trash.id);

  heads.replay(document);
  const tree = await phone.tree();
  const emptied = await requestsOf(phone, () => tree.emptyTrash(trash.id));
  expect(emptied.result).toBe(false);
  expect(emptied.requests.filter((r) => r.includes("/purge"))).toEqual([]);
  expect(phone.incidents.length).toBeGreaterThan(0);
  expect(await readText(laptop, world.documentRef(document))).toBe("restored");
}, 240_000);
