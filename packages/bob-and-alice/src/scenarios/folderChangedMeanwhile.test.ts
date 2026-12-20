import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const isMove = ({ method, path }: ObservedRequest) =>
  method === "POST" && path.endsWith("/move");
const isCreate = ({ method, path }: ObservedRequest) =>
  method === "POST" && path === "/containers/with-metadata-document";

/** Alice's folder for a group with Bob and Carol, and a second device of hers. */
async function start() {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  const team = await world.createGroup(alice, "Team");
  for (const member of [bob, carol]) {
    await world.addToOrganization(alice, member);
    await world.addToGroup(alice, team, member);
  }
  const plans = await world.createFolder(alice, world.root(alice), "Plans");
  await world.shareWithGroup(alice, plans, team, "write");
  const document = await world.createDocument(alice, plans, "before");
  const shelf = await world.createFolder(alice, world.root(alice), "Shelf");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("expected Alice's first device");
  const phone = await world.newDevice(alice);
  await phone.holdFolder(plans.id);
  return { alice, bob, carol, document, laptop, phone, plans, shelf, team };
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

  expect(answers(laptop, isMove)).toEqual([
    "container_mutation_state_stale",
    200,
  ]);
  expect(await queuedChanges(laptop)).toEqual([]);
  await expectAccess(world, document);
  await expectNoSecurityIncidents(world);
}, 240_000);

// Both attempts of one pass come too late. The person has done nothing that the
// server refuses, so the move waits for the next pass and is not given up.
test("a move that comes too late twice is sent again by the next pass", async () => {
  const { alice, bob, carol, document, laptop, phone, plans, shelf, team } =
    await start();
  if (!world) throw new Error("expected a world");
  const first = laptop.transport.hold("before-request", isMove);
  const moving = world.moveFolder(alice, plans, shelf);
  await first.wait({ during: moving });
  await world.removeFromGroup(alice, team, bob, phone);
  const second = laptop.transport.hold("before-request", isMove);
  first.release();
  await second.wait();
  await world.removeFromGroup(alice, team, carol, phone);
  second.release();
  await moving;
  await until(
    async () => (await queuedChanges(laptop)).length === 0,
    "the move to be sent again",
  );

  const all = answers(laptop, isMove);
  expect(all.slice(0, 2)).toEqual([
    "container_mutation_state_stale",
    "container_mutation_state_stale",
  ]);
  expect(all.at(-1)).toBe(200);
  await expectAccess(world, document);
  await expectNoSecurityIncidents(world);
}, 240_000);

test("a new folder whose parent changes meanwhile is made in the changed parent", async () => {
  const { alice, bob, document, laptop, phone, plans, team } = await start();
  if (!world) throw new Error("expected a world");
  const before = answers(laptop, isCreate).length;
  const gate = laptop.transport.hold("before-request", isCreate);
  const making = world.createFolder(alice, plans, "Inside");
  await gate.wait({ during: making });
  await world.removeFromGroup(alice, team, bob, phone);
  gate.release();
  const inside = await making;

  expect(answers(laptop, isCreate).slice(before)).toEqual([
    "container_mutation_state_stale",
    200,
  ]);
  expect(await queuedChanges(laptop)).toEqual([]);
  const note = await world.createDocument(alice, inside, "in the new folder");
  await expectAccess(world, document);
  await expectAccess(world, note);
  await expectNoSecurityIncidents(world);
}, 240_000);
