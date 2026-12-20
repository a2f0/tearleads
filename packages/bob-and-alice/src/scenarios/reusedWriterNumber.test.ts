import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { discardEngineDocumentLocalState } from "@tearleads/client-sdk/engine-workflows";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { until } from "../harness/until";
import { type SharedDocument, World } from "../harness/world";
import type { User } from "../harness/worldTypes";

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
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Notes",
  );
  const document = await current.createDocument(alice, folder, START);
  const laptop = alice.devices[0];
  if (!laptop) throw new Error("alice has no device");
  const phone = await current.newDevice(alice);
  expect(await readText(phone, current.documentRef(document))).toBe(START);
  return { alice, current, document, laptop, phone };
}

async function localIdOf(
  device: Device,
  { documentId }: SharedDocument,
): Promise<string> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) throw device.failure("does not list the note");
  return localId;
}

/** Opens the note as the device has it, without asking the server first. */
async function openAsHeld(
  device: Device,
  document: SharedDocument,
): Promise<DocumentStore> {
  const store = device.sdk.documents.open(
    {
      containerId: document.containerId,
      documentId: document.documentId,
      localId: await localIdOf(device, document),
    },
    { remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  return store;
}

/** Every device, and one that starts empty, ends with all of `parts`. */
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
  for (const device of [...devices, await current.newDevice(alice)]) {
    const text = `${device.label}: ${await readText(device, ref)}`;
    for (const part of parts) expect(text).toContain(part);
  }
}

/** A device whose backup is older than what it has sent since. */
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
// person who types first, or closes the app, goes on under the old number.
test("text typed after a restore reaches the other devices", async () => {
  const { alice, current, document, laptop, phone } = await restoredLaptop();
  const store = await openAsHeld(laptop, document);
  expect(store.getSnapshot().text).toBe(START);
  await store.setText(START + TYPED);

  const restarted = await current.restartDevice(alice, laptop);
  await expectEverywhere(
    current,
    alice,
    document,
    [restarted, phone],
    [START, SENT, TYPED],
  );
}, 240_000);

test("text typed after a restore has caught up reaches the other devices", async () => {
  const { alice, current, document, laptop, phone } = await restoredLaptop();
  const restarted = await current.restartDevice(alice, laptop);
  await current.editDocument(alice, document, START + SENT + TYPED, restarted);
  await expectEverywhere(
    current,
    alice,
    document,
    [restarted, phone],
    [START, SENT, TYPED],
  );
}, 240_000);

// A discarded note comes back empty until its text arrives, and it can be edited
// in that state. The device has forgotten how far it had counted before.
test("text typed into a discarded note before it is back reaches the other devices", async () => {
  const { alice, current, document, laptop, phone } = await noteOnTwoDevices();
  await current.editDocument(alice, document, START + SENT, phone);
  expect(
    await discardEngineDocumentLocalState(
      phone.engine,
      await localIdOf(phone, document),
      document.documentId,
    ),
  ).toBe(true);
  await phone.idle();

  // The device lists the note again only after a change by somebody else.
  const pull = phone.transport.hold(
    "before-request",
    ({ method, path }) =>
      method === "POST" &&
      path.endsWith(`/documents/${document.documentId}/sync`),
  );
  await current.editDocument(alice, document, START + SENT + OTHER, laptop);
  const tree = await phone.tree();
  await until(async () => {
    await tree.refresh();
    await phone.sdk.containerContents
      .discoverContainerDocuments(document.containerId)
      .catch(() => null);
    return Boolean(
      await phone.sdk.documents.findLocalIdByDocumentId(document.documentId),
    );
  }, "the phone to list the note again");
  const store = await openAsHeld(phone, document);
  expect(store.getSnapshot().text).toBe("");
  await store.setText(TYPED);
  pull.release();

  await expectEverywhere(
    current,
    alice,
    document,
    [phone, laptop],
    [START, SENT, OTHER, TYPED],
  );
}, 240_000);
