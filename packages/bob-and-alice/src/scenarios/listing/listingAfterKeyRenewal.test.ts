import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { type User, World } from "../../harness/world";

keepPersistentDeviceBacking(
  "reloads devices across folder and document key renewals",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Ana's note in a folder that Ben can read, on the device Ben starts. */
async function sharedNote(text: string) {
  const running = await World.create();
  world = running;
  const users: User[] = [];
  for (const name of ["ana", "ben", "cem"]) {
    users.push(await running.register(name));
  }
  const [ana, ben, cem] = users;
  const device = ben?.devices[0];
  if (!(ana && ben && cem && device)) throw new Error("Expected three users");
  for (const member of [ben, cem]) await running.addToOrganization(ana, member);
  const folder = await running.createFolder(ana, running.root(ana), "Shared");
  const note = await running.createDocument(ana, folder, text);
  await running.shareWithUser(ana, folder, ben);
  /** Renews the note's key: Cem gets the folder and loses it, then Ana edits. */
  const renewKey = async (edit: string) => {
    await running.shareWithUser(ana, folder, cem);
    await running.revoke(ana, folder, cem);
    await running.editDocument(ana, note, edit);
  };
  await start(device);
  await until(
    () => showsText(device, note.documentId, text),
    "Ben's first copy",
  );
  return { ana, ben, device, folder, note, renewKey, running };
}

/** Starts the app on a stored database with a live realtime connection. */
async function start(device: Device): Promise<void> {
  const handle = await device.openDeviceFirst();
  device.sdk.events.setConnected(true);
  handle.view.updateRuntime(device.sdk.containerContents.workflowRuntime());
}

/** What the device shows of a note without asking the server for it. */
async function shown(device: Device, documentId: string) {
  const rows = (await device.sdk.documents.list())?.rows;
  const row = rows?.find((listed) => listed.documentId === documentId);
  if (!row) return null;
  const store = device.sdk.documents.open(
    { documentId, localId: row.id },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  return { folder: row.containerId, store, text: store.getSnapshot().text };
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
  const { ana, ben, device, note, renewKey, running } =
    await sharedNote("first");
  await renewKey("after the removal");
  expect(await running.contentKeyEpoch(ana, note)).toBe(2);
  const held = await shown(device, note.documentId);
  await held?.store.requestRemoteSyncAndWait(new AbortController().signal);
  expect(await showsText(device, note.documentId, "after the removal")).toBe(
    true,
  );

  const edited = await restartAfter(running, ben, device, () =>
    running.editDocument(ana, note, "while Ben was away"),
  );
  await until(
    () => showsText(edited.device, note.documentId, "while Ben was away"),
    "the edit that only a listing shows",
  );

  const quiet = await restartAfter(
    running,
    ben,
    edited.device,
    async () => undefined,
  );
  await quiet.device.idle();
  expect(reads(quiet.device, note.documentId, quiet.from)).toBe(0);
  expectNoSecurityIncidents(running);
}, 240_000);

// Each renewal puts the key one epoch further ahead of the manifest, which a
// move raises by two. The move itself then arrived only in the folder it left.
test("a start follows a peer's move of a note whose key was renewed three times", async () => {
  const { ana, ben, device, folder, note, renewKey, running } =
    await sharedNote("start");
  const archive = await running.createFolder(ana, running.root(ana), "Archive");
  await running.shareWithUser(ana, archive, ben);
  for (const round of ["one", "two", "three"]) await renewKey(round);
  expect(await running.contentKeyEpoch(ana, note)).toBe(4);
  const held = await shown(device, note.documentId);
  await held?.store.requestRemoteSyncAndWait(new AbortController().signal);
  expect(await showsText(device, note.documentId, "three")).toBe(true);

  const moved = await restartAfter(running, ben, device, async () => {
    await running.linkDocument(ana, note, archive);
    await running.unlinkDocument(ana, note, folder);
  });
  await until(
    async () =>
      (await shown(moved.device, note.documentId))?.folder === archive.id,
    "the note in the folder a peer moved it to",
  );
  expectNoSecurityIncidents(running);
}, 240_000);
