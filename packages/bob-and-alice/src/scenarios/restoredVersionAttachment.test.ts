import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { attachAndBind } from "../harness/attachments";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { World } from "../harness/world";
import { originalDevice } from "../harness/worldTypes";
import {
  expectFile,
  hashOf,
  NAME,
  namedHash,
  openNote,
  replaceAndBind,
  uploadsSince,
} from "./overtakenAttachment.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const OLD = "the label before it was replaced";
const NEW = "the label that replaced it";

/** A note whose file was replaced, with the entries of both versions. */
async function noteWithReplacedFile() {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Labels",
  );
  const document = await current.createDocument(alice, folder, "v1");
  const device = originalDevice(alice);
  const store = await openNote(current, device, document);
  const { documentId } = document;
  const slotId = await attachAndBind(device, store, documentId, NAME, OLD);
  const before = store.getSnapshot();
  const [oldEntry] = before.attachments;
  const oldStorageKey = before.attachmentStorageKeyBySlotId[slotId];
  await replaceAndBind(device, store, documentId, slotId, NEW);
  const [newEntry] = store.getSnapshot().attachments;
  if (!oldEntry || !newEntry) throw device.failure("no attachment");
  expect(newEntry.slotId).toBe(oldEntry.slotId);
  return {
    alice,
    current,
    device,
    document,
    newEntry,
    oldEntry,
    oldStorageKey,
    store,
  };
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

  expect(await restoreFile(store, setup.newEntry)).toBe(true);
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
  device.transport.overrideResponses(
    ({ path }) => path.includes("/attachments/recoverable"),
    () => Response.json([]),
  );
  for (const key of [setup.oldStorageKey, `blob-local-${hashOf(OLD)}`]) {
    if (key) await device.sdk.blobs.store.deleteBytes(key);
  }

  const start = device.transport.history.length;
  expect(await restoreFile(store, setup.oldEntry)).toBe(true);
  await device.idle();
  expect(namedHash(store)).toBe(hashOf(NEW));
  expect(uploadsSince(device, start)).toEqual([]);
  await expectFile(current, device, document, NEW);
  await expectFile(current, await current.newDevice(alice), document, NEW);
  expectNoSecurityIncidents(current);
}, 240_000);
