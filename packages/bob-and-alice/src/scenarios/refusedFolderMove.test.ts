import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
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
  await device.idle();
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

  laptop.setOnline(true);
  (await laptop.tree()).requestSync();
  expect((await refusalOf(laptop, plans)).status).toBe("unavailable");
  expect(await listedInRecovery(laptop)).toEqual({ count: 1, ids: [plans.id] });
  // The folder still points at its destination, which the tree has no more.
  const tree = await laptop.tree();
  const held = (folder: Folder) =>
    tree.getSnapshot().nodes.find(({ id }) => id === folder.id);
  await until(() => !held(archive), "the deletion to reach the laptop");
  expect(held(plans)?.parentId).toBe(archive.id);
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
