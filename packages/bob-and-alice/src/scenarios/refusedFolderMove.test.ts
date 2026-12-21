import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { hasUnsentEdit, readText } from "../harness/documentReads";
import {
  expectNoSecurityIncidents,
  pendingWriteSummariesFor,
} from "../harness/expectations";
import { until } from "../harness/until";
import { type Folder, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Alice's first device, with the folders Plans and Archive. */
async function setUpFolders() {
  world = await World.create();
  const alice = await world.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("Expected Alice's laptop");
  const root = world.root(alice);
  const plans = await world.createFolder(alice, root, "Plans");
  const archive = await world.createFolder(alice, root, "Archive");
  return { alice, archive, laptop, plans, world };
}

async function moveInto(device: Device, folder: Folder, parent: Folder) {
  const tree = await device.tree();
  expect(await tree.moveContainer(folder.id, parent.id)).not.toBeNull();
}

/** Waits until the engine has given up the move, and returns why. */
async function refusalOf(device: Device, folder: Folder) {
  const read = async () => {
    const response = await device.engine.dispatch({
      method: "listLocalIntents",
    });
    if (response.kind !== "localIntents") throw new Error(response.kind);
    return response.intents.find(
      (intent) =>
        intent.lane === "container.move" && intent.subjectId === folder.id,
    );
  };
  await until(
    async () => (await read())?.syncStatus !== "pending",
    "the engine to give up the move",
  );
  const intent = await read();
  return { code: intent?.failureCode, status: intent?.syncStatus };
}

/** What Recovery asks for the folders whose move did not arrive. */
async function listedInRecovery(device: Device) {
  const queries = device.sdk.containerContents.documentQueries();
  const scope = { currentOrganizationId: device.organizationId };
  const summary = await queries.getRecoverySummary(scope);
  return {
    count: summary.pendingFolderMoveCount,
    ids: await queries.listRecoveryFolderMoveIds(scope),
  };
}

/** The folder's queued move, as the write queue shows it. */
function queuedMove(device: Device, folderId: string) {
  return pendingWriteSummariesFor(device, folderId, "container");
}

const REFUSED = [{ primaryRefusalCode: "move_access_denied" }];

async function parentOf(device: Device, folderId: string) {
  const { nodes } = (await device.tree()).getSnapshot();
  return nodes.find((node) => node.id === folderId)?.parentId;
}

/**
 * Bob, offline, moves a folder that Alice has meanwhile made read-only for
 * him. The move is refused once he is back, and stays parked.
 */
async function refusedMove() {
  const scenario = await World.create();
  world = scenario;
  const alice = await scenario.register("alice");
  const bob = await scenario.register("bob");
  await scenario.addToOrganization(alice, bob);
  const editors = await scenario.createGroup(alice, "Editors");
  await scenario.addToGroup(alice, editors, bob);
  const root = scenario.root(alice);
  const shared = await scenario.createFolder(alice, root, "Shared");
  const work = await scenario.createFolder(alice, shared, "Work");
  const archive = await scenario.createFolder(alice, shared, "Archive");
  await scenario.shareWithGroup(alice, shared, editors, "admin");

  const device = bob.devices[0];
  if (!device) throw new Error("Expected Bob's device");
  for (const folder of [shared, work, archive]) {
    await device.holdFolder(folder.id);
  }
  const tree = await device.tree();
  device.setOnline(false);
  await scenario.shareWithGroup(alice, shared, editors, "read");
  expect(await tree.moveContainer(work.id, archive.id)).not.toBeNull();
  device.setOnline(true);
  await until(
    async () =>
      (await queuedMove(device, work.id))[0]?.primaryRefusalCode ===
      "move_access_denied",
    "the refused move to park",
  );
  await device.idle();
  return { alice, archive, bob, device, editors, scenario, shared, work };
}

test("Recovery lists a folder whose destination was deleted for good", async () => {
  const { alice, archive, laptop, plans, world } = await setUpFolders();
  const phone = await world.newDevice(alice);
  await phone.holdFolder(archive.id);
  laptop.setOnline(false);
  // Idle first: until the engine knows that it is offline, it sends the move.
  await laptop.idle();
  await moveInto(laptop, plans, archive);
  expect(await (await phone.tree()).purgeContainer(archive.id)).toBe(true);
  await phone.idle();

  // The laptop learns of the deletion from the refused move, not from a listing.
  laptop.transport.overrideResponses(
    ({ path }) => path === "/containers/parent-lanes/query",
    () => new Response("Unavailable", { status: 503 }),
  );
  laptop.setOnline(true);
  (await laptop.tree()).requestSync();
  expect(await refusalOf(laptop, plans)).toEqual({
    code: "destination_deleted",
    status: "unavailable",
  });
  expect(await listedInRecovery(laptop)).toEqual({ count: 1, ids: [plans.id] });
}, 240_000);

test("a folder with a waiting move and unsent text survives when its destination is deleted for good", async () => {
  const { alice, archive, laptop, plans, world } = await setUpFolders();
  const root = world.root(alice);
  const note = await world.createDocument(alice, plans, "Before move");
  const phone = await world.newDevice(alice);
  await phone.holdFolder(archive.id);
  await phone.holdFolder(plans.id);

  // Warm the parent-lane watermark on laptop (as a running app always has)
  // so reconnect receives only Archive's deletion tombstone, not a full listing.
  await (await laptop.tree()).refresh();
  await laptop.idle();

  laptop.setOnline(false);
  await laptop.idle();
  await moveInto(laptop, plans, archive);
  const localId = await laptop.sdk.documents.findLocalIdByDocumentId(
    note.documentId,
  );
  if (!localId) throw new Error("Expected laptop to hold note");
  const noteStore = laptop.sdk.documents.open({
    containerId: plans.id,
    documentId: note.documentId,
    localId,
  });
  await noteStore.ensureInitialized();
  await noteStore.setText("Unsent text inside waiting move");
  const draftLocalId = crypto.randomUUID();
  const draftStore = laptop.sdk.documents.open({
    containerId: plans.id,
    localId: draftLocalId,
  });
  await draftStore.setText("New local draft inside waiting move");

  // Phone permanently deletes Archive on the server while Plans stays under root.
  expect(await (await phone.tree()).purgeContainer(archive.id)).toBe(true);
  await phone.idle();

  // Laptop comes back online against the real API (discovery + intent replay).
  laptop.setOnline(true);
  const tree = await laptop.tree();
  tree.requestSync();
  await laptop.idle();
  await tree.refreshLocalContainers();

  // Archive is gone, but Plans MUST stay on the device with its unsent text intact!
  expect(await parentOf(laptop, archive.id)).toBeUndefined();
  expect(await parentOf(laptop, plans.id)).toBe(archive.id);
  expect(await refusalOf(laptop, plans)).toMatchObject({
    status: "unavailable",
  });
  expect(await listedInRecovery(laptop)).toEqual({ count: 1, ids: [plans.id] });
  expect(await hasUnsentEdit(laptop, note.documentId)).toBe(true);
  expect(noteStore.getSnapshot().text).toBe("Unsent text inside waiting move");
  expect(draftStore.getSnapshot().text).toBe(
    "New local draft inside waiting move",
  );
  // While the move is parked, unsent text must stay held and NOT leak to root.
  expect(await readText(phone, world.documentRef(note))).toBe("Before move");

  // Cancelling the move returns Plans to root and syncs both unsent notes cleanly.
  expect(await tree.cancelContainerMove(plans.id)).toBe(true);
  await laptop.idle();
  await tree.refreshLocalContainers();
  expect(await parentOf(laptop, plans.id)).toBe(root.id);
  expect(await listedInRecovery(laptop)).toEqual({ count: 0, ids: [] });
  expect(laptop.failedLanes()).toEqual([]);
  await until(
    async () => !(await hasUnsentEdit(laptop, note.documentId)),
    "edited note to sync after cancelling waiting move",
  );
  await until(
    () => draftStore.getSnapshot().documentId !== null,
    "new local note to sync after cancelling waiting move",
  );
  await laptop.idle();

  expect(await readText(phone, world.documentRef(note))).toBe(
    "Unsent text inside waiting move",
  );
  const syncedDraftId = draftStore.getSnapshot().documentId;
  if (!syncedDraftId) throw new Error("Expected draft to have server id");
  expect(
    await readText(phone, {
      containerIds: [plans.id],
      documentId: syncedDraftId,
    }),
  ).toBe("New local draft inside waiting move");
  expectNoSecurityIncidents(world);
}, 240_000);

test("Recovery lists a folder whose move the server forbids", async () => {
  const { archive, laptop, plans } = await setUpFolders();
  laptop.transport.overrideResponses(
    ({ path }) => path === `/containers/${plans.id}/move`,
    () => Response.json({ error: "denied" }, { status: 403 }),
  );
  await moveInto(laptop, plans, archive);
  expect(await refusalOf(laptop, plans)).toEqual({
    code: "move_access_denied",
    status: "denied",
  });
  expect(await listedInRecovery(laptop)).toEqual({ count: 1, ids: [plans.id] });
}, 240_000);

test("a refused folder move lands once the access is back", async () => {
  const { alice, archive, device, editors, scenario, shared, work } =
    await refusedMove();
  await scenario.shareWithGroup(alice, shared, editors, "admin");
  const tree = await device.tree();
  await until(
    async () =>
      (await tree.refresh()) &&
      (await queuedMove(device, work.id)).length === 0,
    "the refused move to land",
  );
  await device.idle();

  const observer = await scenario.newDevice(alice);
  await observer.holdFolder(work.id);
  expect(await parentOf(observer, work.id)).toBe(archive.id);
  expect(await parentOf(device, work.id)).toBe(archive.id);
  expectNoSecurityIncidents(scenario);
}, 240_000);

test("a refused folder move is tried once a launch and once a retry", async () => {
  const { archive, bob, device, scenario, work } = await refusedMove();
  const beforeRestart = device.transport.history.length;
  const relaunched = await scenario.restartDevice(bob, device);
  const sinceRestart =
    relaunched.transport === device.transport ? beforeRestart : 0;
  // A try starts by fetching both folders, and is refused on what they show.
  const tries = () =>
    relaunched.transport.history
      .slice(sinceRestart)
      .filter(
        ({ body, path }) =>
          path === `/containers/${work.id}/move` ||
          (path === "/containers/writer-projections/query" &&
            [work, archive].every(({ id }) =>
              JSON.stringify(body).includes(id),
            )),
      ).length;
  const expectTries = async (count: number, cause: string) => {
    await until(() => tries() >= count, cause);
    await relaunched.idle();
    expect(tries()).toBe(count);
    expect(await queuedMove(relaunched, work.id)).toMatchObject(REFUSED);
  };
  await expectTries(1, "the launch to try the move");

  for (let pass = 0; pass < 5; pass += 1) {
    await relaunched.engine.dispatch({ method: "syncNow", resetBackoff: true });
    await relaunched.idle();
  }
  await expectTries(1, "a plain sync to leave the move alone");

  await relaunched.sdk.containerContents
    .documentQueries()
    .retryPendingWriteItem({
      localId: work.id,
      namespace: null,
      objectKind: "container",
    });
  await expectTries(2, "the retry to try the move");
}, 240_000);
