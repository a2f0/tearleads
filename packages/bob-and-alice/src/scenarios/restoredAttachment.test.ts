import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  listServerAttachmentSlotIds,
  readAttachmentText,
} from "../harness/attachments";
import { readDocument } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const CONTENT = "bytes somebody restored";

// Every writer that sees an attachment removed detaches it on the API. Here the
// API refuses Bob's detach because Alice edited the note meanwhile, and Alice
// restores the file before Bob tries again. Bob's device still remembers the
// refused detach. It must drop it: the file is wanted again, and the API
// deletes a detached file's bytes after a day.
test("a refused detach is dropped once the attachment is restored", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "v1");
  await world.shareWithUser(alice, folder, bob);
  const [aliceDevice] = alice.devices;
  const [bobDevice] = bob.devices;
  if (!aliceDevice || !bobDevice) throw new Error("Expected original devices");
  const { documentId } = document;

  const aliceStore = await readDocument(
    aliceDevice,
    world.documentRef(document),
  );
  if (!aliceStore) throw aliceDevice.failure("cannot open the document");
  const slotId = await attachAndBind(
    aliceDevice,
    aliceStore,
    documentId,
    "wanted.txt",
    CONTENT,
  );
  const [attachment] = aliceStore.getSnapshot().attachments;
  if (!attachment) throw aliceDevice.failure("no attachment");
  expect(
    await readAttachmentText(bobDevice, world, document, "wanted.txt"),
  ).toBe(CONTENT);

  const isDetach = (request: { method: string; path: string }) =>
    request.method === "POST" && request.path.endsWith("/detach");

  // Alice removes the file. Her own detach stays at the network, so Bob's is
  // the first the API judges.
  const aliceDetach = aliceDevice.transport.hold("before-request", isDetach);
  aliceStore.removeAttachment(slotId);
  await aliceDetach.wait();

  const beforeDetach = bobDevice.transport.history.length;
  const bobDetach = bobDevice.transport.hold("before-request", isDetach);
  const bobReads = readDocument(bobDevice, world.documentRef(document));
  await bobDetach.wait();
  // Alice restores the file while Bob's detach is on its way.
  const before = aliceStore.getSnapshot();
  expect(
    await aliceStore.restoreContent({
      attachments: [attachment],
      rows: [],
      structuredFields: before.structuredFields,
      text: before.text,
    }),
  ).toBe(true);
  aliceDetach.drop();
  bobDetach.release();
  await bobReads;

  const detaches = () =>
    bobDevice.transport.history
      .slice(beforeDetach)
      .filter(isDetach)
      .map(({ status, errorCode }) => ({ status, errorCode }));
  await until(() => detaches().length > 0, "Bob's detach to be judged");
  expect(detaches()[0]).toEqual({
    status: 409,
    errorCode: "attachment_document_changed",
  });

  // Bob reads the restore and syncs again. His version now covers it, so the API
  // would accept the detach that his device still remembers.
  await until(async () => {
    const store = await readDocument(bobDevice, world.documentRef(document));
    return (
      store?.getSnapshot().attachments.some((a) => a.slotId === slotId) ?? false
    );
  }, "Bob to read the restored attachment");
  await readDocument(bobDevice, world.documentRef(document));
  expect(detaches()).toHaveLength(1);

  expect(await listServerAttachmentSlotIds(aliceDevice, documentId)).toContain(
    slotId,
  );
  const fresh = await world.newDevice(alice);
  expect(await readAttachmentText(fresh, world, document, "wanted.txt")).toBe(
    CONTENT,
  );
  expectNoSecurityIncidents(world);
}, 240_000);
