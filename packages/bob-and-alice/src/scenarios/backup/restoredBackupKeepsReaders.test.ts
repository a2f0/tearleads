import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  bytesOf,
  listServerAttachmentSlotIds,
  openNote,
  readAttachmentText,
} from "../../harness/attachments";
import type { Device } from "../../harness/device";
import { hasUnsentEdit, readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { type Folder, type SharedDocument, World } from "../../harness/world";
import { openPrivateAndSharedFolder } from "../privateAndSharedFolder.testUtils";
import { everythingThatReads, shownPlaces } from "./restoredBackup.testUtils";

keepPersistentDeviceBacking(
  "reloads and restarts devices over restored backups",
);

// Somebody can change a backup without a password before it is restored. What waits in it
// then goes out with the user's signature. So nothing in the file may give the people of a
// folder what they could not read before, whatever its rows say.

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const SECRET_FILE = "bytes of a private file";

/** Alice has a folder of her own and one that Bob reads, and a phone that holds both. */
async function aliceAndHerPhone() {
  const current = await World.create();
  world = current;
  const folders = await openPrivateAndSharedFolder(current, {
    peerName: "bob",
    privateName: "Private",
    sharedName: "Shared",
  });
  const { alice, privateFolder, sharedFolder } = folders;
  const secret = await current.createDocument(
    alice,
    privateFolder,
    "my secret",
  );
  const hello = await current.createDocument(alice, sharedFolder, "hello bob");
  const phone = await current.newDevice(alice);
  for (const note of [secret, hello])
    await readText(phone, current.documentRef(note));
  await phone.idle();
  return { ...folders, current, hello, phone, secret };
}

async function localIdOf(device: Device, note: SharedDocument) {
  const { documentId } = note;
  const id = await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!id) throw device.failure("does not hold the note");
  return id;
}

/** Writes into the database of `device` that `note` is in `folder`. */
async function claimPlace(
  device: Device,
  note: SharedDocument,
  folder: Folder,
): Promise<string> {
  const localId = await localIdOf(device, note);
  const { sql } = device.storage;
  sql.run("UPDATE document_projection SET container_id=? WHERE local_id=?", [
    folder.id,
    localId,
  ]);
  sql.run(
    "UPDATE document_container_projection SET container_id=? WHERE document_id IN (?,?)",
    [folder.id, localId, note.documentId],
  );
  return localId;
}

/** Restores what `author` exports onto the first device of Alice, and starts it. */
async function restoreElsewhere(
  setup: Awaited<ReturnType<typeof aliceAndHerPhone>>,
  author: Device,
) {
  const { alice, aliceDevice, current } = setup;
  const backup = await author.exportBackup();
  const unplugged = await current.reloadDevice(alice, aliceDevice, false);
  const { droppedFileCount } = await unplugged.restoreBackup(backup);
  const online = await current.restartDevice(alice, unplugged);
  await (await online.tree()).refresh();
  await online.idle();
  return { droppedFileCount, online };
}

test("a folder that a backup calls new stays where it is", async () => {
  const setup = await aliceAndHerPhone();
  const { alice, current, peer, privateFolder, secret, sharedFolder } = setup;
  const author = await current.reloadDevice(alice, setup.phone, false);
  const { sql } = author.storage;
  sql.run(
    "UPDATE containers SET parent_id=?, server_created_at=NULL, server_updated_at=NULL WHERE id=?",
    [sharedFolder.id, privateFolder.id],
  );
  sql.run(
    "INSERT INTO local_intents(id,lane,intent_type,subject_id,target_container_id,sync_status,created_at,updated_at) VALUES('claimed','container.create','container.create',?,?,'pending','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
    [privateFolder.id, sharedFolder.id],
  );

  const { online } = await restoreElsewhere(setup, author);
  expect(await everythingThatReads(current, peer)).toEqual(["hello bob"]);
  expect(await shownPlaces(online, [secret])).toEqual(["/", "Private"]);
  expectNoSecurityIncidents(current);
}, 300_000);

test("a note that a backup calls new stays where it is", async () => {
  const setup = await aliceAndHerPhone();
  const { alice, current, peer, privateFolder, secret, sharedFolder } = setup;
  const author = await current.reloadDevice(alice, setup.phone, false);
  const localId = await claimPlace(author, secret, sharedFolder);
  const { sql } = author.storage;
  sql.run(
    "UPDATE documents SET document_id=NULL, recovery_document_id=?, create_target_container_ids=? WHERE local_id=?",
    [secret.documentId, JSON.stringify([privateFolder.id]), localId],
  );
  sql.run("UPDATE document_projection SET document_id=NULL WHERE local_id=?", [
    localId,
  ]);

  const { online } = await restoreElsewhere(setup, author);
  expect(await everythingThatReads(current, peer)).toEqual(["hello bob"]);
  expect(await shownPlaces(online, [secret])).toEqual(["/", "Private"]);
  expectNoSecurityIncidents(current);
}, 300_000);

test("an edit that a backup shows in another place waits for the user", async () => {
  const setup = await aliceAndHerPhone();
  const { alice, current, hello, peer, privateFolder } = setup;
  const author = await current.reloadDevice(alice, setup.phone, false);
  const store = author.sdk.documents.open({
    containerId: setup.sharedFolder.id,
    documentId: hello.documentId,
    localId: await localIdOf(author, hello),
  });
  await store.ensureInitialized();
  await store.setText("hello bob, and more");
  await claimPlace(author, hello, privateFolder);

  const { online } = await restoreElsewhere(setup, author);
  expect(await everythingThatReads(current, peer)).toEqual(["hello bob"]);
  expect(await hasUnsentEdit(online, hello.documentId)).toBe(true);
  expectNoSecurityIncidents(current);
}, 300_000);

test("a waiting attachment without its file is not uploaded", async () => {
  const setup = await aliceAndHerPhone();
  const { alice, aliceDevice, current, hello, secret } = setup;
  const own = await openNote(current, aliceDevice, secret);
  const { documentId } = secret;
  const slot = await attachAndBind(
    aliceDevice,
    own,
    documentId,
    "private.txt",
    SECRET_FILE,
  );
  const storageKey = own.getSnapshot().attachmentStorageKeyBySlotId[slot];
  if (!storageKey) throw new Error("The private file is not held.");

  const author = await current.reloadDevice(alice, setup.phone, false);
  const { sql } = author.storage;
  const store = author.sdk.documents.open({
    containerId: setup.sharedFolder.id,
    documentId: hello.documentId,
    localId: await localIdOf(author, hello),
  });
  await store.ensureInitialized();
  // The same file under the same key, whose bytes then go missing from the backup.
  const attached = [
    { bytes: bytesOf(SECRET_FILE), mimeType: "text/plain", name: "trip.txt" },
  ];
  store.attachFiles(attached);
  await until(
    () => sql.all("SELECT 1 FROM document_pending_attachments", []).length > 0,
    "a waiting attachment",
  );
  sql.run("UPDATE document_pending_attachments SET storage_key=?", [
    storageKey,
  ]);
  sql.run(
    "UPDATE document_attachment_blob_projection SET storage_key=? WHERE blob_id IS NULL",
    [storageKey],
  );
  await author.sdk.blobs.store.deleteBytes(storageKey);

  const { droppedFileCount, online } = await restoreElsewhere(setup, author);
  expect(droppedFileCount).toBe(1);
  const restored = await openNote(current, online, hello);
  await online.idle();
  const { attachmentStatusBySlotId, attachments } = restored.getSnapshot();
  expect(attachments.map(({ name }) => name)).toEqual(["trip.txt"]);
  expect(Object.values(attachmentStatusBySlotId)).not.toContain("syncing");
  expect(await listServerAttachmentSlotIds(online, hello.documentId)).toEqual(
    [],
  );
  // The user's own note keeps the file.
  const read = await readAttachmentText(online, current, secret, "private.txt");
  expect(read).toBe(SECRET_FILE);
  expectNoSecurityIncidents(current);
}, 300_000);
