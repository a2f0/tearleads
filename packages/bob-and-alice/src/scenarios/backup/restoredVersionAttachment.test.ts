import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { attachAndBind } from "../../harness/attachments";
import type { Device } from "../../harness/device";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { World } from "../../harness/world";
import {
  expectFile,
  hashOf,
  NAME,
  namedHash,
  noteOnFirstDevice,
  replaceAndBind,
  uploadsSince,
} from "../overtakenAttachment.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const OLD = "the label before it was replaced";
const NEW = "the label that replaced it";
const isRecovery = ({ path }: { readonly path: string }) =>
  path.includes("/attachments/recoverable");

/** Where the device keeps the note's only file. */
function shownKey(store: DocumentStore): string | undefined {
  const { attachmentStorageKeyBySlotId, attachments } = store.getSnapshot();
  return attachmentStorageKeyBySlotId[attachments[0]?.slotId ?? ""];
}

/** Deletes the local copies of a file that the note does not name any more. */
async function loseLocalCopies(
  device: Device,
  content: string,
  key: string | undefined,
): Promise<void> {
  for (const copy of new Set([key, `blob-local-${hashOf(content)}`])) {
    if (copy) await device.sdk.blobs.store.deleteBytes(copy);
  }
}

/** A note whose file was replaced, with the entries of both versions. */
async function noteWithReplacedFile() {
  world = await World.create();
  const note = await noteOnFirstDevice(world);
  const { device, store } = note;
  const { documentId } = note.document;
  const slotId = await attachAndBind(device, store, documentId, NAME, OLD);
  const [oldEntry] = store.getSnapshot().attachments;
  const oldKey = shownKey(store);
  await replaceAndBind(device, store, documentId, slotId, NEW);
  const [newEntry] = store.getSnapshot().attachments;
  if (!oldEntry || !newEntry) throw device.failure("no attachment");
  expect(newEntry.slotId).toBe(oldEntry.slotId);
  return { ...note, newEntry, newKey: shownKey(store), oldEntry, oldKey };
}

/** Restores a version that differs from the current one only in its file. */
function restoreFile(
  store: DocumentStore,
  entry: ReturnType<DocumentStore["getSnapshot"]>["attachments"][number],
): Promise<boolean> {
  const { structuredFields, text } = store.getSnapshot();
  return store.restoreContent({
    attachments: [entry],
    rows: [],
    structuredFields,
    text,
  });
}

// The old file used to go up while the note went on naming the newer one. The app
// counted it as restored, other devices disagreed, and there was no way back.
test("restoring a version brings back its replaced file and the note's entry together", async () => {
  const setup = await noteWithReplacedFile();
  const { alice, current, device, document, store } = setup;

  expect(await restoreFile(store, setup.oldEntry)).toBe(true);
  expect(namedHash(store)).toBe(hashOf(OLD));
  await expectFile(current, device, document, OLD);
  await expectFile(current, await current.newDevice(alice), document, OLD);

  // This time the replaced file is not on the device, so it comes from the API.
  await loseLocalCopies(device, NEW, setup.newKey);
  const start = device.transport.history.length;
  expect(await restoreFile(store, setup.newEntry)).toBe(true);
  expect(device.transport.history.slice(start).some(isRecovery)).toBe(true);
  expect(namedHash(store)).toBe(hashOf(NEW));
  await expectFile(current, device, document, NEW);
  await expectFile(current, await current.newDevice(alice), document, NEW);
  expectNoSecurityIncidents(current);
}, 240_000);

// The entry may change only once the old file is at hand. Otherwise the note
// would name a file that nobody has, and lose the one that it still has.
test("restoring a version whose file is gone keeps the newer file", async () => {
  const setup = await noteWithReplacedFile();
  const { alice, current, device, document, store } = setup;
  device.transport.overrideResponses(isRecovery, () => Response.json([]));
  await loseLocalCopies(device, OLD, setup.oldKey);

  const start = device.transport.history.length;
  expect(await restoreFile(store, setup.oldEntry)).toBe(true);
  await device.idle();
  expect(namedHash(store)).toBe(hashOf(NEW));
  expect(uploadsSince(device, start)).toEqual([]);
  await expectFile(current, device, document, NEW);
  await expectFile(current, await current.newDevice(alice), document, NEW);
  expectNoSecurityIncidents(current);
}, 240_000);
