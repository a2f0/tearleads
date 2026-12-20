import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { heldSummary, type SharedDocument, World } from "../harness/world";
import { committedLinks } from "./createRetryAfterPeerChange.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const SETTLE_MS = 60_000;

/** Alice's note in Private, on two devices, and the Team folder that Bob reads. */
async function setUpPrivateNote() {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const own = await world.createFolder(alice, world.root(alice), "Private");
  const team = await world.createFolder(alice, world.root(alice), "Team");
  await world.shareWithUser(alice, team, bob);
  const document = await world.createDocument(alice, own, "v1 private");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("Expected Alice's laptop");
  const phone = await world.newDevice(alice);
  for (const device of [laptop, phone]) {
    await device.holdFolder(own.id);
    await device.holdFolder(team.id);
    await readText(device, world.documentRef(document));
    await device.idle();
  }
  return { alice, bob, document, laptop, own, phone, team, world };
}

/**
 * The API makes the change that `send` asks for, and `device` never hears of it:
 * its connection is down from then on, until the returned call.
 */
async function loseTheAnswer(
  device: Device,
  matches: (request: ObservedRequest) => boolean,
  send: () => Promise<unknown>,
): Promise<() => void> {
  const lost = device.transport.hold("after-response", matches);
  let isDown = false;
  device.transport.overrideResponses(
    () => isDown,
    () => new Response("Network is down", { status: 503 }),
  );
  await send();
  expect((await lost.wait()).status).toBe(200);
  isDown = true;
  device.setOnline(false);
  lost.drop();
  await device.idle();
  return () => {
    isDown = false;
    device.setOnline(true);
  };
}

function post(path: string) {
  return (request: ObservedRequest) =>
    request.method === "POST" && request.path === path;
}

async function moveNote(
  device: Device,
  document: SharedDocument,
  from: string,
  to: string,
): Promise<void> {
  const moved = await device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(device, document),
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: from,
      targetContainerId: to,
    });
  if (!moved.note) throw device.failure("could not move the note");
}

async function pendingMoves(device: Device): Promise<number> {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending.filter((item) =>
    item.operations.some((operation) => operation.kind === "move"),
  ).length;
}

async function untilSettled(device: Device): Promise<void> {
  await until(
    async () => (await pendingMoves(device)) === 0,
    "the move settles",
    SETTLE_MS,
  );
  await device.idle(SETTLE_MS);
}

// The API links a note into a shared folder and the answer is lost. The user
// moves it back before the device is online again. Bob could read the note in
// between, but not what is written after the way back.
test("a note that was moved back after a lost answer leaves the shared folder", async () => {
  const { alice, document, laptop, own, phone, team, world } =
    await setUpPrivateNote();
  const reconnect = await loseTheAnswer(
    laptop,
    post(`/documents/${document.documentId}/link`),
    () => moveNote(laptop, document, own.id, team.id),
  );
  world.model.linkDocument(document.documentId, team.id);
  await moveNote(laptop, document, team.id, own.id);
  // Until the server has confirmed it, the way back is still to be sent.
  expect(await pendingMoves(laptop)).toBe(1);

  reconnect();
  await untilSettled(laptop);
  world.model.unlinkDocument(document.documentId, team.id);
  expect(await committedLinks(laptop, document)).toEqual([own.id]);

  await world.editDocument(alice, document, "v2 private again");
  await expectAccess(world, document);
  for (const device of [laptop, phone]) {
    const { containerId } = await heldSummary(device, document);
    expect({ device: device.label, containerId }).toEqual({
      device: device.label,
      containerId: own.id,
    });
  }
  expectNoSecurityIncidents(world);
}, 300_000);

// Nothing is sent for a cancelled move. The device asks where the note is, and
// shows that the shared folder has it.
test("a move that was cancelled after a lost answer shows where the note is", async () => {
  const { document, laptop, own, team, world } = await setUpPrivateNote();
  const reconnect = await loseTheAnswer(
    laptop,
    post(`/documents/${document.documentId}/link`),
    () => moveNote(laptop, document, own.id, team.id),
  );
  const { id: localId } = await heldSummary(laptop, document);
  const cancelled = await laptop.sdk.containerContents
    .documentLinks()
    .cancelDocumentMove({ localId });
  expect(cancelled.cancelled).toBe(true);
  expect(await pendingMoves(laptop)).toBe(1);

  const sent = laptop.transport.history.length;
  reconnect();
  await untilSettled(laptop);
  const changes = laptop.transport.history
    .slice(sent)
    .filter(({ path }) => path.endsWith("link"));
  expect(changes).toEqual([]);
  const both = [own.id, team.id].sort();
  expect(await committedLinks(laptop, document)).toEqual(both);
  const shown = await laptop.sdk.containerContents
    .documentQueries()
    .listLinkedContainerIdsByDocumentIds([document.documentId]);
  expect([...(shown.get(document.documentId) ?? [])].sort()).toEqual(both);
  expectNoSecurityIncidents(world);
}, 300_000);

// The same for a folder, which moves in one request.
test("a folder that was moved back after a lost answer leaves the shared folder", async () => {
  const { alice, laptop, own, phone, team, world } = await setUpPrivateNote();
  const folder = await world.createFolder(alice, own, "Plans");
  const document = await world.createDocument(alice, folder, "v1 plans");
  const reconnect = await loseTheAnswer(
    laptop,
    post(`/containers/${folder.id}/move`),
    async () => (await laptop.tree()).moveContainer(folder.id, team.id),
  );
  world.model.moveContainer(folder.id, team.id);
  await (await laptop.tree()).moveContainer(folder.id, own.id);
  expect(await pendingMoves(laptop)).toBe(1);

  reconnect();
  await untilSettled(laptop);
  world.model.moveContainer(folder.id, own.id);
  await world.editDocument(alice, document, "v2 plans, private again");
  await expectAccess(world, document);
  await phone.holdFolder(folder.id);
  expectNoSecurityIncidents(world);
}, 300_000);
