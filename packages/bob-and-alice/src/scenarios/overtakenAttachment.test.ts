import { afterEach, expect, test } from "bun:test";
import { attachAndBind } from "../harness/attachments";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { documentWrite } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";
import { originalDevice } from "../harness/worldTypes";
import {
  expectFile,
  fileOf,
  hashOf,
  isBind,
  NAME,
  namedHash,
  openNote,
  replaceAndBind,
  setOnline,
  uploadsSince,
} from "./overtakenAttachment.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const ORIGINAL = "the card that both devices replaced";
const LAPTOP = "the card from the laptop";
const PHONE = "the card from the phone";

// Of two replacements that did not know of each other, the note names the one of
// the device that had seen more changes to the note. The time does not count.
// Typing this before a replacement therefore settles which one the note names.
const MORE_CHANGES = "v1, and many more changes than one replacement makes";

async function twoDevices() {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Cards",
  );
  const document = await current.createDocument(alice, folder, "v1");
  const laptop = originalDevice(alice);
  const laptopStore = await openNote(current, laptop, document);
  const phone = await current.newDevice(alice);
  const phoneStore = await openNote(current, phone, document);
  return { alice, current, document, laptop, laptopStore, phone, phoneStore };
}

async function twoDevicesWithOneFile() {
  const setup = await twoDevices();
  const { current, document, laptop, laptopStore, phone } = setup;
  const slotId = await attachAndBind(
    laptop,
    laptopStore,
    document.documentId,
    NAME,
    ORIGINAL,
  );
  await expectFile(current, phone, document, ORIGINAL);
  return { ...setup, slotId };
}

// The phone used to send its file although the note named the laptop's. The API
// then gave out the phone's file for the laptop's entry, and deleted the laptop's
// file a day later.
test("a file replaced offline does not displace the one that the note names", async () => {
  const setup = await twoDevicesWithOneFile();
  const { alice, current, document, laptop, laptopStore, phone, phoneStore } =
    setup;
  setOnline(phone, phoneStore, document, false);
  await phoneStore.replaceAttachment(setup.slotId, fileOf(PHONE));
  await laptopStore.setText(MORE_CHANGES);
  await replaceAndBind(
    laptop,
    laptopStore,
    document.documentId,
    setup.slotId,
    LAPTOP,
  );

  const start = phone.transport.history.length;
  setOnline(phone, phoneStore, document, true);
  const reopened = await openNote(current, phone, document);
  await until(
    () => namedHash(reopened) === hashOf(LAPTOP),
    "the phone to read which file the note names",
  );
  await phone.idle();
  expect(uploadsSince(phone, start)).toEqual([]);

  const fresh = await current.newDevice(alice);
  for (const device of [phone, laptop, fresh]) {
    await expectFile(current, device, document, LAPTOP);
  }
  expect(uploadsSince(phone, start)).toEqual([]);
  expectNoSecurityIncidents(current);
}, 240_000);

test("a file replaced offline goes up if the note names it", async () => {
  const setup = await twoDevicesWithOneFile();
  const { alice, current, document, laptop, laptopStore, phone, phoneStore } =
    setup;
  setOnline(phone, phoneStore, document, false);
  await phoneStore.setText(MORE_CHANGES);
  await phoneStore.replaceAttachment(setup.slotId, fileOf(PHONE));
  await replaceAndBind(
    laptop,
    laptopStore,
    document.documentId,
    setup.slotId,
    LAPTOP,
  );

  setOnline(phone, phoneStore, document, true);
  const reopened = await openNote(current, phone, document);
  const fresh = await current.newDevice(alice);
  for (const device of [phone, laptop, fresh]) {
    await expectFile(current, device, document, PHONE);
  }
  expect(namedHash(reopened)).toBe(hashOf(PHONE));
  expectNoSecurityIncidents(current);
}, 240_000);

// Here the phone's file is on its way when the laptop replaces it. The API refuses
// the phone's file because the note changed. The phone reads the note and must
// compare again before it repeats the upload.
test("an upload that is overtaken on its way is not repeated", async () => {
  const setup = await twoDevicesWithOneFile();
  const { alice, current, document, laptop, laptopStore, phone, phoneStore } =
    setup;
  const start = phone.transport.history.length;
  const phoneBind = phone.transport.hold("before-request", isBind);
  await phoneStore.replaceAttachment(setup.slotId, fileOf(PHONE));
  await phoneBind.wait();

  await laptopStore.setText(MORE_CHANGES);
  await laptop.idle();
  // The laptop's file stays at the network, so the API still has the original and
  // refuses the phone's file only for the changed note.
  const laptopStart = laptop.transport.history.length;
  const laptopBind = laptop.transport.hold("before-request", isBind);
  await laptopStore.replaceAttachment(setup.slotId, fileOf(LAPTOP));
  await laptopBind.wait();
  const isNoteWrite = documentWrite(document.documentId);
  await until(
    () =>
      laptop.transport.history
        .slice(laptopStart)
        .some((request) => isNoteWrite(request) && request.status === 200),
    "the API to have the laptop's note",
  );

  const phoneBinds = () =>
    phone.transport.history
      .slice(start)
      .filter(isBind)
      .map(({ errorCode, status }) => ({ errorCode, status }));
  phoneBind.release();
  await until(
    () => phoneBinds()[0]?.status !== undefined,
    "the phone's file to be judged",
  );
  const refused = { errorCode: "attachment_document_changed", status: 409 };
  expect(phoneBinds()[0]).toEqual(refused);
  laptopBind.release();

  const fresh = await current.newDevice(alice);
  for (const device of [laptop, phone, fresh]) {
    await expectFile(current, device, document, LAPTOP);
  }
  expect(phoneBinds()).toEqual([refused]);
  expectNoSecurityIncidents(current);
}, 240_000);

for (const kind of ["first file", "replacement"] as const) {
  test(`a ${kind} still goes up after a restart in the middle of its upload`, async () => {
    const setup =
      kind === "replacement"
        ? await twoDevicesWithOneFile()
        : { ...(await twoDevices()), slotId: null };
    const { alice, current, document, laptop, phone, phoneStore } = setup;
    const bind = phone.transport.hold("before-request", isBind);
    if (setup.slotId === null) phoneStore.attachFiles([fileOf(PHONE)]);
    else await phoneStore.replaceAttachment(setup.slotId, fileOf(PHONE));
    await bind.wait();
    setOnline(phone, phoneStore, document, false);
    bind.drop();
    await phone.idle();

    const restarted = await current.restartDevice(alice, phone);
    const reopened = await openNote(current, restarted, document);
    for (const device of [restarted, laptop]) {
      await expectFile(current, device, document, PHONE);
    }
    expect(namedHash(reopened)).toBe(hashOf(PHONE));
    // It went on with the upload that it had begun.
    expect(
      restarted.transport.history.some(
        ({ method, path }) =>
          method === "GET" && /^\/blobs\/stages\/multipart\/[^/]+$/.test(path),
      ),
    ).toBe(true);
    expectNoSecurityIncidents(current);
  }, 240_000);
}
