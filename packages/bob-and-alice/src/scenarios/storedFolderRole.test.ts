import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import { hasStoredRole, storeFolderRole } from "../harness/storedFolderRole";
import { until } from "../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  World,
} from "../harness/world";
import {
  asksWhatIsNewIn,
  ensureSystemFolder as ensureFolder,
  type SystemSlot,
  shareFolderWithSystemSlot,
} from "./listedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Alice's second install took the role of her system folder from a listing
 * before roles were checked: its database gives `slot` to the folder that she
 * shares with Bob. It starts again offline, so nothing has corrected it yet.
 */
async function installWithStoredRole(
  actual: World,
  name: "Contacts" | "Trash",
  isFalse: boolean,
): Promise<{
  bobDevice: Device;
  install: Device;
  notes: Folder;
  root: Folder;
  secret: SharedDocument;
  shared: Folder;
  signed: string;
  slot: SystemSlot;
}> {
  const { alice, bobDevice, shared, signed, slot } =
    await shareFolderWithSystemSlot(actual, name);
  const notes = await actual.createFolder(alice, actual.root(alice), "Private");
  const secret = await actual.createDocument(alice, notes, "for me only");

  const second = await actual.newDevice(alice);
  expect(await readText(second, actual.documentRef(secret))).toBe(
    "for me only",
  );
  for (const id of [shared.id, signed]) await second.holdFolder(id);
  await second.idle();
  if (isFalse) {
    storeFolderRole(second, slot, shared.id, signed);
  }
  const install = await second.restart(false);
  return {
    bobDevice,
    install,
    notes,
    root: actual.root(alice),
    secret,
    shared,
    signed,
    slot,
  };
}

async function moveTo(
  device: Device,
  note: SharedDocument,
  sourceContainerId: string,
  targetContainerId: string,
): Promise<void> {
  await device.sdk.containerContents.documentLinks().moveDocumentToContainer({
    expandNode: () => undefined,
    mergeDocumentSummary: () => undefined,
    note: await heldSummary(device, note),
    replaceLinkedContainers: true,
    setLinkedContainerIdsForDocument: () => undefined,
    sourceContainerId,
    targetContainerId,
  });
}

/** Makes a contact in `target`, which the server has not seen yet. */
async function makeContact(install: Device, target: string) {
  const contact = install.sdk.documents.open({
    containerId: target,
    documentId: null,
    initialDocumentKind: "contact",
    initialStructuredFields: { firstName: "Carol", lastName: "Secret" },
    initialText: "",
    localId: crypto.randomUUID(),
  });
  await contact.ensureInitialized();
  return contact;
}

// The role is the only difference between the two runs of each scenario.
for (const isFalse of [true, false]) {
  const stored = isFalse ? "a false" : "the true";

  test(`a delete queued with ${stored} stored Trash`, async () => {
    world = await World.create();
    const { bobDevice, install, notes, secret, shared, signed, slot } =
      await installWithStoredRole(world, "Trash", isFalse);

    const target = await ensureFolder(install, slot, "Trash");
    expect(target).toBe(isFalse ? shared.id : signed);
    await moveTo(install, secret, notes.id, target);
    install.setOnline(true);
    await install.idle();

    await bobDevice.holdFolder(shared.id);
    const bobReads = await readText(bobDevice, {
      containerIds: [shared.id],
      documentId: secret.documentId,
    });
    expect(bobReads).toBeNull();
    const shown = await heldSummary(install, secret);
    expect(shown.containerId).toBe(isFalse ? notes.id : signed);

    // The next delete finds the real Trash and goes through.
    const trash = await ensureFolder(install, slot, "Trash");
    expect(trash).toBe(signed);
    if (isFalse) await moveTo(install, secret, notes.id, trash);
    await install.idle();
    expect((await heldSummary(install, secret)).containerId).toBe(signed);
    expect(install.failedLanes()).toEqual([]);
  }, 240_000);

  test(`a contact made with ${stored} stored Contacts`, async () => {
    world = await World.create();
    const { bobDevice, install, shared, signed, slot } =
      await installWithStoredRole(world, "Contacts", isFalse);

    const target = await ensureFolder(install, slot, "Contacts");
    expect(target).toBe(isFalse ? shared.id : signed);
    const contact = await makeContact(install, target);
    install.setOnline(true);
    contact.updateRuntime(install.sdk.documents.workflowRuntime(target));
    await install.idle();

    // The app looks its Contacts up again and finds the signed one.
    expect(await ensureFolder(install, slot, "Contacts")).toBe(signed);
    await install.idle();
    const { documentId } = contact.getSnapshot();
    if (!documentId) throw install.failure("the contact was never sent");
    expect(
      (await heldSummary(install, { containerId: signed, documentId }))
        .containerId,
    ).toBe(signed);

    await bobDevice.holdFolder(shared.id);
    const bobStore = await readDocument(bobDevice, {
      containerIds: [shared.id],
      documentId,
    }).catch(() => null);
    expect(bobStore?.getSnapshot().structuredFields ?? null).toBeNull();
    expect(install.failedLanes()).toEqual([]);
  }, 240_000);
}

// That listing says what is new since the last one, so it does not name the real
// Contacts. Only a full one does, and the device has to ask for it. The false
// role is dropped once the signer of the folder's head is known.
test("the real Contacts is found if a listing was on its way as the false one was dropped", async () => {
  world = await World.create();
  const { install, root, shared, signed, slot } = await installWithStoredRole(
    world,
    "Contacts",
    true,
  );
  // This opens the folder tree, which is listed at once when the device is online.
  expect(await ensureFolder(install, slot, "Contacts")).toBe(shared.id);
  const contact = await makeContact(install, shared.id);
  const signer = install.transport.hold("after-response", ({ path }) =>
    path.startsWith("/auth/device-states/"),
  );
  const listing = install.transport.hold("after-response", (request) =>
    asksWhatIsNewIn(request, root.id),
  );
  install.setOnline(true);
  contact.updateRuntime(install.sdk.documents.workflowRuntime(shared.id));
  await signer.wait();
  // The live connection normally brings this listing. If its first attempt fails, the
  // next one waits for the answer about the signer that is held above, so the test asks
  // itself. Not earlier: a second listing in the queue would do what this test expects
  // of the device.
  await listing
    .wait(5_000)
    .catch(() =>
      install.engine.dispatch({ method: "syncNow", parentId: root.id }),
    );
  await listing.wait();
  expect(hasStoredRole(install, slot, shared.id)).toBe(true);
  signer.release();
  await until(
    () => !hasStoredRole(install, slot, shared.id),
    "the false Contacts to lose its role",
  );
  listing.release();
  await install.idle();

  expect(await ensureFolder(install, slot, "Contacts")).toBe(signed);
  await install.idle();
  expect(install.failedLanes()).toEqual([]);
}, 240_000);
