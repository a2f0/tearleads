import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { attachAndBind, readAttachmentText } from "../harness/attachments";
import type { Device } from "../harness/device";
import { readDocument } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { type SharedDocument, World } from "../harness/world";
import { originalDevice } from "../harness/worldTypes";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const NAME = "lost.txt";
const CONTENT = "bytes one device lost";
const isDownload = ({ method, path }: { method: string; path: string }) =>
  method === "GET" && /^\/blobs\/[^/]+\/download$/.test(path);

const downloads = (device: Device) =>
  device.transport.history.filter(isDownload).length;

async function openNote(
  current: World,
  device: Device,
  document: SharedDocument,
): Promise<DocumentStore> {
  const store = await readDocument(device, current.documentRef(document));
  if (!store) throw device.failure("cannot open the document");
  return store;
}

/** The note's only file as its page shows it. */
function shownFile(store: DocumentStore) {
  const snapshot = store.getSnapshot();
  const slotId = snapshot.attachments[0]?.slotId ?? "";
  return {
    status: snapshot.attachmentStatusBySlotId[slotId],
    storageKey: snapshot.attachmentStorageKeyBySlotId[slotId],
  };
}

async function loseFile(device: Device, store: DocumentStore): Promise<void> {
  const { storageKey } = shownFile(store);
  if (!storageKey) throw device.failure("no local file to lose");
  await device.sdk.blobs.store.deleteBytes(storageKey);
}

/** Looks at the note as the app does when it opens one. Returns how to leave. */
async function showNote(store: DocumentStore): Promise<() => void> {
  const leave = store.subscribe(() => {});
  await store.checkHeldAttachments();
  return leave;
}

// A browser may drop stored files while the database keeps their rows. The
// attachment then counted as downloaded for good although its file was gone.
test("a lost attachment file comes back when its note is opened", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const folder = await world.createFolder(alice, world.root(alice), "Files");
  const document = await world.createDocument(alice, folder, "v1");
  const device = originalDevice(alice);
  const store = await openNote(world, device, document);
  await attachAndBind(device, store, document.documentId, NAME, CONTENT);

  // The API does not have the file: it is asked for once, and stays marked.
  let isGone = true;
  device.transport.overrideResponses(isDownload, () =>
    isGone ? Response.json({ error: "Blob not found" }, { status: 404 }) : null,
  );
  await loseFile(device, store);
  const before = downloads(device);
  for (let opened = 0; opened < 2; opened += 1) {
    const leave = await showNote(store);
    await until(() => downloads(device) > before, "the file to be asked for");
    await device.idle();
    expect(shownFile(store)).toEqual({
      status: "unavailable",
      storageKey: undefined,
    });
    leave();
  }
  expect(downloads(device)).toBe(before + 1);

  // "Retry Download" asks once more, and now the API has it.
  isGone = false;
  const leave = await showNote(store);
  store.requestRemoteSync();
  await until(
    () => shownFile(store).storageKey !== undefined,
    "the retry to bring the file",
  );
  expect(shownFile(store).status).toBeUndefined();
  expect(downloads(device)).toBe(before + 2);
  leave();
  expect(await readAttachmentText(device, world, document, NAME)).toBe(CONTENT);

  // Lost again, and found out offline. The app hands its notes the new
  // connection and checks again, which brings the file.
  const later = await world.restartDevice(alice, device);
  const reopened = await openNote(world, later, document);
  await later.idle();
  const connect = (online: boolean) => {
    later.setOnline(online);
    reopened.updateRuntime(later.sdk.documents.workflowRuntime(folder.id));
  };
  const beforeReopen = downloads(later);
  connect(false);
  await loseFile(later, reopened);
  const leaveReopened = await showNote(reopened);
  expect(shownFile(reopened).status).toBe("unavailable");
  connect(true);
  await reopened.checkHeldAttachments();
  await until(
    () => shownFile(reopened).storageKey !== undefined,
    "the file to come back",
  );
  expect(shownFile(reopened).status).toBeUndefined();
  expect(downloads(later)).toBe(beforeReopen + 1);
  leaveReopened();
  expect(await readAttachmentText(later, world, document, NAME)).toBe(CONTENT);
  expectNoSecurityIncidents(world);
}, 240_000);
