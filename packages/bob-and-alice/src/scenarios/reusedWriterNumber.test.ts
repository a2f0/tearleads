import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { discardEngineDocumentLocalState } from "@tearleads/client-sdk/engine-workflows";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { until } from "../harness/until";
import { type SharedDocument, World } from "../harness/world";
import type { User } from "../harness/worldTypes";

// A device writes each note under a number of its own. If its copy of the note
// starts again, or goes back, the next edit must not take numbers that the server
// already has: every other device would leave that edit out, for good.

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const START = "the start.";
const SENT = " Sent before.";
const OTHER = " From the other device.";
const TYPED = " Typed afterwards.";

async function noteOnTwoDevices() {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const laptop = alice.devices[0];
  if (!laptop) throw new Error("alice has no device");
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Notes",
  );
  const document = await current.createDocument(alice, folder, START);
  const phone = await current.newDevice(alice);
  expect(await readText(phone, current.documentRef(document))).toBe(START);
  return { alice, current, document, laptop, phone };
}

/** Opens the note as the device has it, without asking the server first. */
async function openAsHeld(
  device: Device,
  document: SharedDocument,
): Promise<DocumentStore> {
  const { containerId, documentId } = document;
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) throw device.failure("does not list the note");
  const store = device.sdk.documents.open(
    { containerId, documentId, localId },
    { remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  return store;
}

/** Adds `text` to the note on a device that first reads what the others sent. */
async function addOn(
  current: World,
  alice: User,
  document: SharedDocument,
  device: Device,
  text: string,
): Promise<void> {
  const held = await readText(device, current.documentRef(document));
  await current.editDocument(alice, document, held + text, device);
}

/** Every device, and one that starts empty, ends with the same text. */
async function expectEverywhere(
  current: World,
  alice: User,
  document: SharedDocument,
  devices: readonly Device[],
  parts: readonly string[],
): Promise<void> {
  const ref = current.documentRef(document);
  for (const device of devices) {
    await readText(device, ref);
    await device.idle();
  }
  const texts: Record<string, string | null> = {};
  for (const device of [...devices, await current.newDevice(alice)]) {
    texts[device.label] = await readText(device, ref);
  }
  const incomplete = Object.entries(texts).filter(
    ([, text]) => !parts.every((part) => text?.includes(part)),
  );
  expect(incomplete).toEqual([]);
  expect(new Set(Object.values(texts)).size).toBe(1);
}

/** A device whose backup is older than what it has sent since, still offline. */
async function restoredLaptop() {
  const setup = await noteOnTwoDevices();
  const { alice, current, document, phone } = setup;
  const backup = await setup.laptop.exportBackup();
  await current.editDocument(alice, document, START + SENT, setup.laptop);
  expect(await readText(phone, current.documentRef(document))).toBe(
    START + SENT,
  );
  const laptop = await current.reloadDevice(alice, setup.laptop, false);
  await laptop.restoreBackup(backup);
  return { ...setup, laptop };
}

// The app renews the number only with the button "Reload App" after a restore. A
// person who types first, or closes the app, went on under the old number.
for (const sendsFirst of [true, false]) {
  const order = sendsFirst ? "before" : "after";
  test(`text typed after a restore reaches the others if it is sent ${order} theirs`, async () => {
    const { alice, current, document, laptop, phone } = await restoredLaptop();
    const store = await openAsHeld(laptop, document);
    expect(store.getSnapshot().text).toBe(START);
    await store.setText(START + TYPED);

    const send = async () => {
      const restarted = await current.restartDevice(alice, laptop);
      await readText(restarted, current.documentRef(document));
      await restarted.idle();
      return restarted;
    };
    const early = sendsFirst ? await send() : null;
    await addOn(current, alice, document, phone, OTHER);
    const restarted = early ?? (await send());
    await expectEverywhere(
      current,
      alice,
      document,
      [restarted, phone],
      [START, SENT, OTHER, TYPED],
    );
  }, 240_000);
}

test("text typed after a restored device has caught up reaches the others", async () => {
  const { alice, current, document, laptop, phone } = await restoredLaptop();
  const restarted = await current.restartDevice(alice, laptop);
  await addOn(current, alice, document, restarted, TYPED);
  await expectEverywhere(
    current,
    alice,
    document,
    [restarted, phone],
    [START, SENT, TYPED],
  );
}, 240_000);

/** Refuses the note's text to `device`, as a server in trouble, until it is called. */
function holdText(device: Device, { documentId }: SharedDocument): () => void {
  let held = true;
  device.transport.overrideResponses(
    ({ body, method, path }) =>
      held &&
      method === "POST" &&
      (path.endsWith(`/documents/${documentId}/sync`) ||
        (path.endsWith("/documents/pulls/query") &&
          JSON.stringify(body).includes(documentId))),
    () => new Response(null, { status: 503 }),
  );
  return () => {
    held = false;
  };
}

/** Types into a note that the device lists again but whose text is not there yet. */
async function typeBeforeTheTextIsBack(
  device: Device,
  document: SharedDocument,
): Promise<void> {
  const tree = await device.tree();
  await until(async () => {
    await tree.refresh();
    void device.sdk.containerContents
      .discoverContainerDocuments(document.containerId)
      .catch(() => null);
    return Boolean(
      await device.sdk.documents.findLocalIdByDocumentId(document.documentId),
    );
  }, `${device.label} to list the note`);
  const store = await openAsHeld(device, document);
  expect(store.getSnapshot().text).toBe("");
  await store.setText(TYPED);
}

test("text typed into a discarded note before it is back reaches the others", async () => {
  const { alice, current, document, laptop, phone } = await noteOnTwoDevices();
  await addOn(current, alice, document, phone, SENT);
  const localId = await phone.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  expect(
    await discardEngineDocumentLocalState(
      phone.engine,
      localId ?? "",
      document.documentId,
    ),
  ).toBe(true);
  const giveText = holdText(phone, document);
  // The device lists the note again only after a change by somebody else.
  await addOn(current, alice, document, laptop, OTHER);
  await typeBeforeTheTextIsBack(phone, document);
  giveText();

  await expectEverywhere(
    current,
    alice,
    document,
    [phone, laptop],
    [START, SENT, OTHER, TYPED],
  );
}, 240_000);

// After a reset the app renews the seed behind the numbers. A second open tab, or
// an app that closes in between, keeps the old one.
test("text typed after a reset that kept the seed reaches the others", async () => {
  const { alice, current, document, laptop, phone } = await noteOnTwoDevices();
  await addOn(current, alice, document, phone, SENT);
  const giveText = holdText(phone, document);
  const reset = await phone.reset();
  alice.devices[alice.devices.indexOf(phone)] = reset;
  await typeBeforeTheTextIsBack(reset, document);
  giveText();

  await expectEverywhere(
    current,
    alice,
    document,
    [reset, laptop],
    [START, SENT, TYPED],
  );
}, 240_000);
