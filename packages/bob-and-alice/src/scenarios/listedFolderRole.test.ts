import { afterEach, expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import { type Folder, heldSummary, type User, World } from "../harness/world";
import {
  aliceWithBob,
  listSlotOn,
  type SystemSlot,
} from "./listedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// The app derives this slot from a key the server never sees. The server still
// knows its value, because it stores and lists the folder that has it.
const CONTACTS_SLOT: SystemSlot =
  "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc";
const CREATE_PATH = "/containers/with-metadata-document";
const PROJECTIONS_PATH = "/containers/writer-projections/query";

function firstDevice(user: User): Device {
  const device = user.devices[0];
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** Alice's account with a system folder, and a folder she shares with Bob. */
async function shareFolder(
  actual: World,
  name: "Contacts" | "Trash",
): Promise<{
  alice: User;
  bobDevice: Device;
  shared: Folder;
  signed: string;
  slot: SystemSlot;
}> {
  const { alice, bob, bobDevice } = await aliceWithBob(actual);
  const device = firstDevice(alice);
  const slot =
    name === "Contacts"
      ? CONTACTS_SLOT
      : deriveOrganizationTrashSystemSlot(device.organizationId);
  const folder = await (await device.tree()).ensureSystemContainer(slot, name);
  if (!folder) throw device.failure(`could not make ${name}`);
  await device.idle();
  const root = actual.root(alice);
  actual.model.addContainer({ containerId: folder.id, parentId: root.id });
  const shared = await actual.createFolder(alice, root, "Shared with Bob");
  await actual.shareWithUser(alice, shared, bob);
  return { alice, bobDevice, shared, signed: folder.id, slot };
}

/** What the app does before it writes: it looks the folder up by its slot. */
async function findSystemFolder(
  device: Device,
  slot: SystemSlot,
  name: string,
): Promise<string> {
  const folder = await (await device.tree()).ensureSystemContainer(slot, name);
  if (!folder) throw device.failure(`could not find ${name}`);
  return folder.id;
}

// `lies` is the only difference in the next two scenarios: the listing gives
// the folder that Alice shares with Bob the role of her own system folder. The
// signed heads of both folders stay as they are.
for (const lies of [true, false]) {
  const listing = lies ? "lies" : "is true";

  test(`a deleted note goes to the signed Trash when the listing ${listing}`, async () => {
    world = await World.create();
    const { alice, bobDevice, shared, signed, slot } = await shareFolder(
      world,
      "Trash",
    );
    const secret = await world.createFolder(
      alice,
      world.root(alice),
      "Private",
    );
    const note = await world.createDocument(alice, secret, "for me only");

    const second = await world.newDevice(alice);
    const edited = lies ? listSlotOn(second, slot, shared.id) : () => 0;
    expect(await readText(second, world.documentRef(note))).toBe("for me only");
    await second.holdFolder(shared.id);
    await second.holdFolder(signed);
    await second.idle();

    const target = await findSystemFolder(second, slot, "Trash");
    await second.sdk.containerContents.documentLinks().moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(second, note),
      replaceLinkedContainers: true,
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: secret.id,
      targetContainerId: target,
    });
    await second.idle();

    await bobDevice.holdFolder(shared.id);
    const bobReads = await readText(bobDevice, {
      containerIds: [shared.id],
      documentId: note.documentId,
    });
    expect(edited() > 0).toBe(lies);
    expect(target).toBe(signed);
    expect(bobReads).toBeNull();
  }, 180_000);

  test(`a new contact goes to the signed Contacts when the listing ${listing}`, async () => {
    world = await World.create();
    const { alice, bobDevice, shared, signed, slot } = await shareFolder(
      world,
      "Contacts",
    );

    const second = await world.newDevice(alice);
    const edited = lies ? listSlotOn(second, slot, shared.id) : () => 0;
    await second.holdFolder(shared.id);
    await second.holdFolder(signed);
    await second.idle();

    const target = await findSystemFolder(second, slot, "Contacts");
    const contact = second.sdk.documents.open({
      containerId: target,
      documentId: null,
      initialDocumentKind: "contact",
      initialStructuredFields: { firstName: "Carol", lastName: "Secret" },
      initialText: "",
      localId: crypto.randomUUID(),
    });
    await contact.ensureInitialized();
    contact.requestSync();
    await second.idle();
    const { documentId } = contact.getSnapshot();
    if (!documentId) throw second.failure("the contact was not uploaded");

    await bobDevice.holdFolder(shared.id);
    const bobStore = await readDocument(bobDevice, {
      containerIds: [shared.id],
      documentId,
    }).catch(() => null);
    expect(edited() > 0).toBe(lies);
    expect(target).toBe(signed);
    expect(bobStore?.getSnapshot().structuredFields ?? null).toBeNull();
  }, 180_000);
}

// The app asks for a confirmed listing before it makes a system folder. A
// listing that names one without its signed head confirms nothing, also after
// a restart, so no second folder is made. Once the head arrives, a new install
// uses the account's folder.
test("a new install makes no second Contacts while the listed one is unproven", async () => {
  world = await World.create();
  const { alice, signed, slot } = await shareFolder(world, "Contacts");
  const second = await world.newDevice(alice);
  let isWithheld = true;
  let refused = 0;
  second.transport.overrideResponses(
    ({ path }) => isWithheld && path === PROJECTIONS_PATH,
    () => {
      refused += 1;
      return Response.json({ error: "unavailable" }, { status: 503 });
    },
  );
  const confirmListing = async (device: Device) =>
    (await device.tree()).refreshRootLane({
      confirmRootChildListing: true,
      includeActiveRootChildLane: true,
    });
  const ensure = async (device: Device) =>
    (await device.tree()).ensureSystemContainer(slot, "Contacts");

  expect(await confirmListing(second)).toBe(false);
  expect(await ensure(second)).toBeNull();
  const restarted = await world.restartDevice(alice, second);
  expect(await confirmListing(restarted)).toBe(false);
  expect(await ensure(restarted)).toBeNull();
  expect(refused).toBeGreaterThan(1);

  isWithheld = false;
  expect(await confirmListing(restarted)).toBe(true);
  expect((await ensure(restarted))?.id).toBe(signed);
  await restarted.idle();
  const created = restarted.transport.history.filter(
    ({ path }) => path === CREATE_PATH,
  );
  expect(created).toEqual([]);
}, 180_000);
