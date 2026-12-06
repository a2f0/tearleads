import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import {
  type ConnectedRealtimeSocket,
  connectRealtimeSocket,
  type WsFrame,
} from "../harness/realtimeClient";
import { dropRealtimeHub } from "../harness/serverFaults";
import { refusalCodes, sharedFolder } from "../harness/sharedFolder";
import { wipeKeyValueStore } from "../harness/storageLoss";

let world: World | null = null;
const sockets: ConnectedRealtimeSocket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) {
    socket.close();
  }
  world?.dispose();
  world = null;
});

function forwardHints(device: Device) {
  let nextEventId = 0;
  return (frame: WsFrame) => {
    if (
      frame.type === "document_update_created" ||
      frame.type === "document_mutation_created" ||
      frame.type === "container_mutation_created" ||
      frame.type === "container_children_changed" ||
      frame.type === "container_path_changed"
    ) {
      device.sdk.events.push({ ...frame, id: String(nextEventId++) });
    }
  };
}

// A `RealtimeHub` Durable Object eviction drops every open WebSocket and wipes
// all server-side container interest state. Devices continue syncing by pull
// while disconnected, then mint a fresh ticket, reconnect, and re-declare
// container interest: the fresh hub re-authorizes only currently readable
// folders (dropping folders revoked during the outage), catches up edits made
// while down, and resumes live hint delivery with no security incidents.
test("devices reconnect, re-authorize interest, and resume live hints after a realtime hub restart", async () => {
  world = await World.create();
  const { alice, bob, folder, document, bobDevice } = await sharedFolder(world);
  const child = await world.createFolder(alice, folder, "Child");
  const childDoc = await world.createDocument(alice, child, "child v1\n");
  const revokedFolder = await world.createFolder(
    alice,
    world.root(alice),
    "TempShare",
  );
  await world.shareWithUser(alice, revokedFolder, bob);

  const handle = await bobDevice.openDeviceFirst();
  await bobDevice.holdFolder(folder.id);
  await bobDevice.holdFolder(child.id);
  await bobDevice.holdFolder(revokedFolder.id);

  const initialSocket = await connectRealtimeSocket(
    bobDevice,
    forwardHints(bobDevice),
  );
  sockets.push(initialSocket);
  expect(
    (
      await initialSocket.declare([folder.id, child.id, revokedFolder.id])
    ).sort(),
  ).toEqual([folder.id, child.id, revokedFolder.id].sort());

  bobDevice.sdk.events.setConnected(true);
  handle.view.updateRuntime(bobDevice.sdk.containerContents.workflowRuntime());

  const beforeHint = initialSocket.frames.length;
  await world.editDocument(alice, document, "seed\nlive before drop\n");
  await initialSocket.waitForFrame(
    beforeHint,
    (frame) =>
      frame.type === "document_update_created" &&
      frame.documentId === document.documentId,
    "live update hint before hub restart",
  );
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nlive before drop\n",
  );

  // Drop the realtime hub: all sockets close with 1012 and all interest state
  // disappears on the server.
  expect(dropRealtimeHub()).toBeGreaterThanOrEqual(1);
  const closed = await initialSocket.waitForClose();
  expect(closed.code).toBe(1012);
  bobDevice.sdk.events.setConnected(false);
  handle.view.updateRuntime(bobDevice.sdk.containerContents.workflowRuntime());

  // While Bob has no realtime socket, Alice edits, creates a new document, and
  // revokes `revokedFolder`.
  await world.editDocument(
    alice,
    document,
    "seed\nlive before drop\nwhile hub down\n",
  );
  const createdOffline = await world.createDocument(
    alice,
    child,
    "created during hub outage\n",
  );
  await world.revoke(alice, revokedFolder, bob);

  // Even before reconnecting the socket, pull sync still converges.
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nlive before drop\nwhile hub down\n",
  );
  expect(await readText(bobDevice, world.documentRef(createdOffline))).toBe(
    "created during hub outage\n",
  );

  // Reconnect with a fresh WebSocket ticket and re-declare the old folder set:
  // the fresh hub authorizes only folders Bob still holds access to.
  const reconnected = await connectRealtimeSocket(
    bobDevice,
    forwardHints(bobDevice),
  );
  sockets.push(reconnected);
  expect(
    (await reconnected.declare([folder.id, child.id, revokedFolder.id])).sort(),
  ).toEqual([folder.id, child.id].sort());
  bobDevice.sdk.events.setConnected(true);
  handle.view.updateRuntime(bobDevice.sdk.containerContents.workflowRuntime());

  const afterReconnect = reconnected.frames.length;
  await world.editDocument(alice, childDoc, "child v1\nafter reconnect\n");
  await reconnected.waitForFrame(
    afterReconnect,
    (frame) =>
      frame.type === "document_update_created" &&
      frame.documentId === childDoc.documentId,
    "live update hint after hub reconnect",
  );
  const childRef = world.documentRef(childDoc);
  await until(
    async () =>
      (await readText(bobDevice, childRef)) === "child v1\nafter reconnect\n",
    "Bob to converge on live edit after realtime reconnect",
  );
  expectNoSecurityIncidents(world);
}, 180_000);

// Losing both `KeyValueStore` (sessions and WebSocket tickets) and
// `RealtimeHub` at once: the socket closes, the next ticket or sync attempt
// fails with `session_refresh_required`, the device renews its session
// silently with its keys, reconnects, and receives live hints again.
test("after a key-value store wipe and realtime hub restart, devices renew sessions and reconnect", async () => {
  world = await World.create();
  const { alice, folder, document, bobDevice } = await sharedFolder(world);
  const initialSocket = await connectRealtimeSocket(
    bobDevice,
    forwardHints(bobDevice),
  );
  sockets.push(initialSocket);
  expect(await initialSocket.declare([folder.id])).toEqual([folder.id]);

  wipeKeyValueStore();
  expect(dropRealtimeHub()).toBeGreaterThanOrEqual(1);
  expect((await initialSocket.waitForClose()).code).toBe(1012);

  // A sync request triggers transparent session renewal with Bob's keys.
  await world.editDocument(alice, document, "seed\nafter kv and hub wipe\n");
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter kv and hub wipe\n",
  );
  expect(refusalCodes(bobDevice)).toContain("session_refresh_required");

  // With the renewed session, Bob mints a fresh WebSocket ticket, reconnects,
  // re-declares interest, and receives subsequent live hints.
  const reconnected = await connectRealtimeSocket(
    bobDevice,
    forwardHints(bobDevice),
  );
  sockets.push(reconnected);
  expect(await reconnected.declare([folder.id])).toEqual([folder.id]);
  const from = reconnected.frames.length;
  await world.editDocument(
    alice,
    document,
    "seed\nafter kv and hub wipe\nlive again\n",
  );
  await reconnected.waitForFrame(
    from,
    (frame) =>
      frame.type === "document_update_created" &&
      frame.documentId === document.documentId,
    "live update hint after KV wipe and hub restart",
  );
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter kv and hub wipe\nlive again\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
