import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  listServerAttachmentSlotIds,
  readAttachmentText,
} from "../../harness/attachments";
import { readDocument } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { documentWrite } from "../../harness/transport";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import { originalDevice } from "../../harness/worldTypes";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const CONTENT = "bytes somebody restored";

// Every device of a writer that sees an attachment removed detaches it on the API.
// Here the API refuses the phone's detach because the note was edited meanwhile,
// and the laptop restores the file before the phone tries again. The phone still
// remembers the refused detach. It must drop it: the file is wanted again, and
// the API deletes a detached file's bytes after a day.
test("a refused detach is dropped once the attachment is restored", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const folder = await world.createFolder(alice, world.root(alice), "Files");
  const document = await world.createDocument(alice, folder, "v1");
  const laptop = originalDevice(alice);
  const phone = await world.newDevice(alice);
  const { documentId } = document;
  const note = world.documentRef(document);

  const laptopStore = await readDocument(laptop, note);
  if (!laptopStore) throw laptop.failure("cannot open the document");
  const slotId = await attachAndBind(
    laptop,
    laptopStore,
    documentId,
    "wanted.txt",
    CONTENT,
  );
  const [attachment] = laptopStore.getSnapshot().attachments;
  if (!attachment) throw laptop.failure("no attachment");
  expect(await readAttachmentText(phone, world, document, "wanted.txt")).toBe(
    CONTENT,
  );

  const isDetach = (request: { method: string; path: string }) =>
    request.method === "POST" && request.path.endsWith("/detach");

  // The laptop removes the file. Its own detach stays at the network, so the
  // phone's is the first the API judges.
  const laptopDetach = laptop.transport.hold("before-request", isDetach);
  laptopStore.removeAttachment(slotId);
  await laptopDetach.wait();

  const beforeDetach = phone.transport.history.length;
  const phoneDetach = phone.transport.hold("before-request", isDetach);
  const phoneReads = readDocument(phone, note);
  await phoneDetach.wait();
  // The laptop restores the file while the phone's detach is on its way. The
  // API judges the detach only after it has the restore.
  const before = laptopStore.getSnapshot();
  const beforeRestore = laptop.transport.history.length;
  const hasUnsentEdit = async () =>
    (
      await laptop.sdk.containerContents.documentQueries().listPendingWrites()
    ).some((row) => row.remoteId === documentId);
  expect(await hasUnsentEdit()).toBe(false);
  const restored = laptopStore.restoreContent({
    attachments: [attachment],
    rows: [],
    structuredFields: before.structuredFields,
    text: before.text,
  });
  // The stored restore waits behind the laptop's own detach, which fails now.
  await until(hasUnsentEdit, "the laptop to store the restore");
  laptopDetach.drop();
  expect(await restored).toBe(true);
  await until(
    () =>
      laptop.transport.history
        .slice(beforeRestore)
        .filter(documentWrite(documentId))
        .some(({ status }) => status === 200),
    "the restore to reach the API",
  );
  phoneDetach.release();
  await phoneReads;

  const detaches = () =>
    phone.transport.history
      .slice(beforeDetach)
      .filter(isDetach)
      .map(({ status, errorCode }) => ({ status, errorCode }));
  await until(
    () => detaches()[0]?.status !== undefined,
    "the phone's detach to be judged",
  );
  expect(detaches()[0]).toEqual({
    status: 409,
    errorCode: "attachment_document_changed",
  });

  // The phone reads the restore and syncs again. Its version now covers it, so
  // the API would accept the detach that it still remembers.
  await until(async () => {
    const store = await readDocument(phone, note);
    return (
      store?.getSnapshot().attachments.some((a) => a.slotId === slotId) ?? false
    );
  }, "the phone to read the restored attachment");
  await readDocument(phone, note);
  expect(detaches()).toHaveLength(1);

  expect(await listServerAttachmentSlotIds(laptop, documentId)).toContain(
    slotId,
  );
  const fresh = await world.newDevice(alice);
  expect(await readAttachmentText(fresh, world, document, "wanted.txt")).toBe(
    CONTENT,
  );
  expectNoSecurityIncidents(world);
}, 240_000);
