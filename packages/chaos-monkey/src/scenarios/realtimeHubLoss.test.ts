import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import {
  type SharedDocument,
  type User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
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

function ticketRequests(device: Device) {
  return device.transport.history.filter(
    ({ method, path }) => method === "POST" && path === "/auth/ws-ticket",
  );
}

function authVerifyRequests(device: Device) {
  return device.transport.history.filter(
    ({ method, path }) => method === "POST" && path === "/auth/verify",
  );
}

async function currentRealtimeState(device: Device): Promise<string | null> {
  const status = await device.engine.dispatch({ method: "syncStatus" });
  return status.kind === "syncStatus" ? status.status.realtimeState : null;
}

async function waitForRealtimeAcknowledged(
  device: Device,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  await until(
    async () => (await currentRealtimeState(device)) === "acknowledged",
    label,
    timeoutMs,
  );
  await device.idle();
}

async function localDocumentText(
  device: Device,
  documentId: string,
): Promise<string | null> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = device.sdk.documents.open(
    { documentId, localId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  if (!(await store.ensureInitialized())) return null;
  return store.getSnapshot().text;
}

async function waitForLocalText(
  device: Device,
  documentId: string,
  expected: string,
  label: string,
): Promise<void> {
  await until(
    async () => (await localDocumentText(device, documentId)) === expected,
    label,
  );
}

async function withObservedSyncTraces(
  device: Device,
  run: (traces: readonly string[]) => Promise<void>,
): Promise<void> {
  if (!device.engine.onSyncTrace) {
    throw device.failure("engine does not expose onSyncTrace");
  }
  const traces: string[] = [];
  const unsubscribe = device.engine.onSyncTrace((message) => {
    traces.push(message);
  });
  try {
    await run(traces);
  } finally {
    unsubscribe();
  }
}

async function dropHubAndWaitForClose(
  traces: readonly string[],
  label: string,
): Promise<void> {
  expect(dropRealtimeHub()).toBeGreaterThanOrEqual(1);
  await until(
    () => traces.some((message) => message.includes("code=1012")),
    label,
  );
}

function documentSyncRequests(device: Device, documentId: string) {
  const path = `/documents/${documentId}/sync`;
  return device.transport.history.filter((entry) => entry.path === path);
}

async function editAndWaitForUpdateHint(
  current: World,
  author: User,
  socket: ConnectedRealtimeSocket,
  document: SharedDocument,
  nextText: string,
  label: string,
): Promise<void> {
  const from = socket.frames.length;
  await current.editDocument(author, document, nextText);
  await socket.waitForFrame(
    from,
    (frame) =>
      frame.type === "document_update_created" &&
      frame.documentId === document.documentId,
    label,
  );
}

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

  await editAndWaitForUpdateHint(
    world,
    alice,
    initialSocket,
    document,
    "seed\nlive before drop\n",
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

  await editAndWaitForUpdateHint(
    world,
    alice,
    reconnected,
    childDoc,
    "child v1\nafter reconnect\n",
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
  await editAndWaitForUpdateHint(
    world,
    alice,
    reconnected,
    document,
    "seed\nafter kv and hub wipe\nlive again\n",
    "live update hint after KV wipe and hub restart",
  );
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter kv and hub wipe\nlive again\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);

// Automatic engine reconnect & backoff loop: without any manual socket
// management, the live sync engine (`CoLocatedRustSyncEffectRunner` +
// `WasmSyncRuntime`) observes the `1012` close on a `RealtimeHub` wipe, backs
// off across transient `POST /auth/ws-ticket` `503` failures, mints a fresh
// ticket, reconnects, re-declares interest (dropping folders revoked during
// the outage), and resumes live-hint-driven pulls automatically.
test("the live sync engine automatically reconnects with backoff and resumes hints after a realtime hub restart", async () => {
  const current = await World.create();
  world = current;
  const { alice, bob, folder, document, bobDevice } =
    await sharedFolder(current);
  const revokedFolder = await current.createFolder(
    alice,
    current.root(alice),
    "TempShare",
  );
  const revokedDoc = await current.createDocument(
    alice,
    revokedFolder,
    "revoked v1\n",
  );
  await current.shareWithUser(alice, revokedFolder, bob);
  await bobDevice.holdFolder(folder.id);
  await bobDevice.holdFolder(revokedFolder.id);
  expect(await readText(bobDevice, current.documentRef(revokedDoc))).toBe(
    "revoked v1\n",
  );

  await withObservedSyncTraces(bobDevice, async (traces) => {
    await waitForRealtimeAcknowledged(
      bobDevice,
      "Bob's engine WebSocket to reach acknowledged before hub wipe",
    );

    await current.editDocument(alice, document, "seed\nlive before hub wipe\n");
    await waitForLocalText(
      bobDevice,
      document.documentId,
      "seed\nlive before hub wipe\n",
      "Bob's engine to pull pre-wipe live edit via automatic WebSocket hint",
    );

    // Keep rejecting `/auth/ws-ticket` with `503` until both the revocation
    // completes and at least one backoff failure has been served, guaranteeing
    // the revocation lands before interest re-declaration.
    const ticketsBefore = ticketRequests(bobDevice).length;
    let ticketOutageActive = true;
    let outageResponses = 0;
    bobDevice.transport.overrideResponses(
      ({ method, path }) => method === "POST" && path === "/auth/ws-ticket",
      () => {
        if (ticketOutageActive) {
          outageResponses += 1;
          return Response.json(
            { error: "Temporary ticket outage" },
            { status: 503 },
          );
        }
        return null;
      },
    );

    await dropHubAndWaitForClose(
      traces,
      "Bob's engine to observe WebSocket close code 1012",
    );

    await current.revoke(alice, revokedFolder, bob);
    await current.editDocument(alice, revokedDoc, "revoked v2\n");
    await until(
      () => outageResponses >= 1,
      "Bob's engine to hit at least one 503 ticket failure during backoff",
    );
    ticketOutageActive = false;

    // Backoff retries past the 503 ticket failure, mints a fresh 200 ticket,
    // and returns to `acknowledged` automatically.
    await until(
      async () => {
        const statuses = ticketRequests(bobDevice)
          .slice(ticketsBefore)
          .map(({ status }) => status);
        const first503 = statuses.indexOf(503);
        const recovered200 =
          first503 >= 0 ? statuses.indexOf(200, first503 + 1) : -1;
        return (
          recovered200 > first503 &&
          (await currentRealtimeState(bobDevice)) === "acknowledged"
        );
      },
      "Bob's engine to back off past 503, mint a fresh ticket, and reconnect",
      20_000,
    );
    // Let reconnect catch-up settle so the next edit is delivered only by hint.
    await bobDevice.idle();

    const revokedSyncsBefore = documentSyncRequests(
      bobDevice,
      revokedDoc.documentId,
    ).length;
    await current.editDocument(alice, revokedDoc, "revoked v3\n");
    await current.editDocument(
      alice,
      document,
      "seed\nlive before hub wipe\nlive after engine reconnect\n",
    );
    await waitForLocalText(
      bobDevice,
      document.documentId,
      "seed\nlive before hub wipe\nlive after engine reconnect\n",
      "Bob's engine to pull post-reconnect edit via automatic live hint",
    );
    await bobDevice.idle();
    // Fresh hub dropped interest for `revokedFolder` on reconnect, so Alice's
    // post-reconnect edit triggers no hint-driven sync for `revokedDoc`.
    expect(documentSyncRequests(bobDevice, revokedDoc.documentId).length).toBe(
      revokedSyncsBefore,
    );
    expect(await localDocumentText(bobDevice, revokedDoc.documentId)).toBe(
      "revoked v1\n",
    );
    expectNoSecurityIncidents(current);
  });
}, 180_000);

// Automatic engine recovery across simultaneous `KeyValueStore` and
// `RealtimeHub` wipes: the engine observes `1012`, hits
// `session_refresh_required` on its reconnect ticket request, transparently
// renews its session with device keys, reconnects its WebSocket, and pulls a
// subsequent live edit via hint without any manual pull or socket setup.
test("the live sync engine renews its session and automatically reconnects after a key-value store and realtime hub wipe", async () => {
  const current = await World.create();
  world = current;
  const { alice, folder, document, bobDevice } = await sharedFolder(current);
  await bobDevice.holdFolder(folder.id);

  await withObservedSyncTraces(bobDevice, async (traces) => {
    await waitForRealtimeAcknowledged(
      bobDevice,
      "Bob's engine WebSocket to reach acknowledged before combined wipe",
    );

    const ticketsBefore = ticketRequests(bobDevice).length;
    const loginsBefore = authVerifyRequests(bobDevice).length;
    wipeKeyValueStore();
    await dropHubAndWaitForClose(
      traces,
      "Bob's engine to observe WebSocket close code 1012 after combined wipe",
    );
    await until(
      async () => {
        const recentTickets = ticketRequests(bobDevice).slice(ticketsBefore);
        const recentLogins = authVerifyRequests(bobDevice).slice(loginsBefore);
        return (
          refusalCodes(bobDevice).includes("session_refresh_required") &&
          recentTickets.some(({ status }) => status === 401) &&
          recentLogins.some(({ status }) => status === 200) &&
          (await currentRealtimeState(bobDevice)) === "acknowledged"
        );
      },
      "Bob's engine to renew its session and reconnect",
      20_000,
    );
    await bobDevice.idle();

    await current.editDocument(
      alice,
      document,
      "seed\nlive after automatic kv and hub recovery\n",
    );
    await waitForLocalText(
      bobDevice,
      document.documentId,
      "seed\nlive after automatic kv and hub recovery\n",
      "Bob's engine to pull live edit via hint after automatic session renewal",
    );
    expectNoSecurityIncidents(current);
  });
}, 180_000);
