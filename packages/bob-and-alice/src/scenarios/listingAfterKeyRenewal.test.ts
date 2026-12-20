import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Starts the app on a stored database with a live realtime connection. */
async function start(device: Device): Promise<void> {
  const handle = await device.openDeviceFirst();
  device.sdk.events.setConnected(true);
  handle.view.updateRuntime(device.sdk.containerContents.workflowRuntime());
}

/** What the device shows of a note without asking the server for it. */
async function shown(device: Device, documentId: string) {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = device.sdk.documents.open(
    { documentId, localId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  if (!(await store.ensureInitialized())) return null;
  const listed = await device.sdk.documents.list();
  return {
    folder: listed?.rows.find((row) => row.id === localId)?.containerId ?? null,
    store,
    text: store.getSnapshot().text,
  };
}

async function showsText(device: Device, documentId: string, text: string) {
  return (await shown(device, documentId))?.text === text;
}

/** Requests that read the note itself, which no listing does. */
function reads(device: Device, documentId: string, from: number): number {
  return device.transport.history
    .slice(from)
    .filter(
      ({ method, path }) =>
        method === "POST" && path === `/documents/${documentId}/sync`,
    ).length;
}

/** Closes the app on `user`'s device, and starts it again after `whileClosed`. */
async function restartAfter(
  running: World,
  user: User,
  device: Device,
  whileClosed: () => Promise<void>,
): Promise<{ device: Device; from: number }> {
  await device.idle();
  device.setOnline(false);
  await whileClosed();
  const next = await running.reloadDevice(user, device);
  const from = next.transport.history.length;
  await start(next);
  return { device: next, from };
}

// A listing names the epoch of a note's access manifest, and removing a member
// renews the note's key under the same manifest. A device that stored the key's
// epoch took every later listing for an old one and showed the old text.
test("a start reads a peer's edit of a note whose key was renewed, and reads it once", async () => {
  world = await World.create();
  const ana = await world.register("ana");
  const ben = await world.register("ben");
  const cem = await world.register("cem");
  await world.addToOrganization(ana, ben);
  await world.addToOrganization(ana, cem);
  const folder = await world.createFolder(ana, world.root(ana), "Shared");
  const note = await world.createDocument(ana, folder, "first");
  await world.shareWithUser(ana, folder, ben);
  await world.shareWithUser(ana, folder, cem);

  let device = ben.devices[0];
  if (!device) throw new Error("Expected Ben's device");
  await start(device);
  await until(
    () => showsText(device as Device, note.documentId, "first"),
    "Ben's first copy",
  );

  await world.revoke(ana, folder, cem);
  await world.editDocument(ana, note, "after the removal");
  expect(await world.contentKeyEpoch(ana, note)).toBe(2);
  const held = await shown(device, note.documentId);
  await held?.store.requestRemoteSyncAndWait(new AbortController().signal);
  expect(await showsText(device, note.documentId, "after the removal")).toBe(
    true,
  );

  const running = world;
  const edited = await restartAfter(running, ben, device, () =>
    running.editDocument(ana, note, "while Ben was away"),
  );
  device = edited.device;
  await until(
    () => showsText(edited.device, note.documentId, "while Ben was away"),
    "the edit that only a listing shows",
  );

  const quiet = await restartAfter(running, ben, device, async () => undefined);
  await quiet.device.idle();
  expect(reads(quiet.device, note.documentId, quiet.from)).toBe(0);
  expectNoSecurityIncidents(world);
}, 240_000);

// Each renewal puts the key one epoch further ahead of the manifest, which a
// move raises by two. The move itself then arrived only in the folder it left.
test("a start follows a peer's move of a note whose key was renewed three times", async () => {
  world = await World.create();
  const ana = await world.register("ana");
  const ben = await world.register("ben");
  const cem = await world.register("cem");
  await world.addToOrganization(ana, ben);
  await world.addToOrganization(ana, cem);
  const folder = await world.createFolder(ana, world.root(ana), "Shared");
  const archive = await world.createFolder(ana, world.root(ana), "Archive");
  const note = await world.createDocument(ana, folder, "start");
  await world.shareWithUser(ana, folder, ben);
  await world.shareWithUser(ana, archive, ben);

  for (const round of ["one", "two", "three"]) {
    await world.shareWithUser(ana, folder, cem);
    await world.revoke(ana, folder, cem);
    await world.editDocument(ana, note, round);
  }
  expect(await world.contentKeyEpoch(ana, note)).toBe(4);

  const device = ben.devices[0];
  if (!device) throw new Error("Expected Ben's device");
  await start(device);
  await until(
    () => showsText(device, note.documentId, "three"),
    "Ben's copy of the last round",
  );

  const running = world;
  const moved = await restartAfter(running, ben, device, async () => {
    await running.linkDocument(ana, note, archive);
    await running.unlinkDocument(ana, note, folder);
  });
  await until(
    async () =>
      (await shown(moved.device, note.documentId))?.folder === archive.id,
    "the note in the folder a peer moved it to",
  );
  expectNoSecurityIncidents(world);
}, 240_000);
