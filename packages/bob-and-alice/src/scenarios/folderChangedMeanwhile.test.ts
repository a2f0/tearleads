import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readFolderName } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { type Folder, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const OUTDATED = "container_mutation_state_stale";
const isMove = ({ method, path }: ObservedRequest) =>
  method === "POST" && path.endsWith("/move");
const isCreate = ({ method, path }: ObservedRequest) =>
  method === "POST" && path === "/containers/with-metadata-document";
const isShare = ({ method, path }: ObservedRequest) =>
  method === "POST" && path.endsWith("/share");

/** Alice's folder for a group with Bob, and a second device of hers. */
async function start() {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const team = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, team, bob);
  const plans = await world.createFolder(alice, world.root(alice), "Plans");
  await world.shareWithGroup(alice, plans, team, "write");
  const document = await world.createDocument(alice, plans, "before");
  const shelf = await world.createFolder(alice, world.root(alice), "Shelf");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("expected Alice's first device");
  const phone = await world.newDevice(alice);
  await phone.holdFolder(plans.id);
  return { alice, bob, document, laptop, phone, plans, shelf, team };
}

/** How the API answered the requests of `device` that `matches` picks. */
function answers(
  device: Device,
  matches: (request: ObservedRequest) => boolean,
): (string | number | undefined)[] {
  return device.transport.history
    .filter(matches)
    .map(({ errorCode, status }) => errorCode ?? status);
}

async function queuedChanges(device: Device) {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending
    .filter(({ objectKind }) => objectKind === "container")
    .map(({ primaryRefusalCode }) => primaryRefusalCode);
}

// The laptop reads the folder and signs the move. Before the move arrives, the
// phone takes Bob out of the group, which gives the folder a new key.
test("a folder whose group changes while it is moved is read again and moved", async () => {
  const { alice, bob, document, laptop, phone, plans, shelf, team } =
    await start();
  if (!world) throw new Error("expected a world");
  const gate = laptop.transport.hold("before-request", isMove);
  const moving = world.moveFolder(alice, plans, shelf);
  await gate.wait({ during: moving });
  await world.removeFromGroup(alice, team, bob, phone);
  gate.release();
  await moving;

  expect(answers(laptop, isMove)).toEqual([OUTDATED, 200]);
  expect(await queuedChanges(laptop)).toEqual([]);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 240_000);

// The server uses the same answer for other outdated parts, which a second read may
// not settle. Such a move is given up, so that what was queued after it goes on.
test("a move that is refused for good holds up no later move", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const root = world.root(alice);
  const stuck = await world.createFolder(alice, root, "Stuck");
  const notes = await world.createFolder(alice, root, "Notes");
  const shelf = await world.createFolder(alice, root, "Shelf");
  const document = await world.createDocument(alice, notes, "in Notes");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("expected Alice's first device");
  const isMoveOf = (folder: Folder) => (request: ObservedRequest) =>
    isMove(request) && request.path.includes(folder.id);
  laptop.transport.overrideResponses(isMoveOf(stuck), () =>
    Response.json(
      { code: OUTDATED, error: "Container KEK epoch is stale" },
      { status: 409 },
    ),
  );

  // The API never moves this one, so the model does not hear of it either.
  const refused = await (await laptop.tree()).moveContainer(stuck.id, shelf.id);
  expect(refused).not.toBeNull();
  await world.moveFolder(alice, notes, shelf);

  expect(new Set(answers(laptop, isMoveOf(stuck)))).toEqual(
    new Set([OUTDATED]),
  );
  expect(answers(laptop, isMoveOf(notes))).toEqual([200]);
  expect(await queuedChanges(laptop)).toEqual(["server_rejected"]);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a new folder whose parent changes meanwhile is made in the changed parent", async () => {
  const { alice, bob, document, laptop, phone, plans, team } = await start();
  if (!world) throw new Error("expected a world");
  // The share has changed the folder itself. The first try is made for that.
  const shared = answers(laptop, isCreate).length;
  await world.createFolder(alice, plans, "After the share");
  expect(answers(laptop, isCreate).slice(shared)).toEqual([200]);

  const before = answers(laptop, isCreate).length;
  const gate = laptop.transport.hold("before-request", isCreate);
  const making = world.createFolder(alice, plans, "Inside");
  await gate.wait({ during: making });
  await world.removeFromGroup(alice, team, bob, phone);
  gate.release();
  const inside = await making;

  expect(answers(laptop, isCreate).slice(before)).toEqual([OUTDATED, 200]);
  expect(await queuedChanges(laptop)).toEqual([]);
  const note = await world.createDocument(alice, inside, "in the new folder");
  await expectAccess(world, document);
  await expectAccess(world, note);
  expectNoSecurityIncidents(world);
}, 240_000);

// The phone renames the folder while the laptop's share is on its way.
test("a folder that is renamed while it is shared keeps the name and the share", async () => {
  const { alice, laptop, phone, shelf } = await start();
  if (!world) throw new Error("expected a world");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await phone.holdFolder(shelf.id);

  const gate = laptop.transport.hold("before-request", isShare);
  const sharing = world.shareWithUser(alice, shelf, carol);
  await gate.wait({ during: sharing });
  const renamed = await (await phone.tree()).renameContainer(shelf.id, "Board");
  expect(renamed).not.toBeNull();
  await phone.idle();
  // The server has the new name before the share arrives.
  expect(await queuedChanges(phone)).toEqual([]);
  gate.release();
  await sharing;

  const [reader] = carol.devices;
  if (!reader) throw new Error("expected Carol's device");
  await reader.holdFolder(shelf.id);
  for (const device of [laptop, reader]) {
    const isRenamed = async () =>
      (await readFolderName(device, shelf.id)) === "Board";
    await until(isRenamed, "the folder's new name", 60_000);
  }
  await expectAccess(world, await world.createDocument(alice, shelf, "on it"));
  expectNoSecurityIncidents(world);
}, 240_000);
