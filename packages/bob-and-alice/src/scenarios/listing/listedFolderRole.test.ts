import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import { heldSummary, World } from "../../harness/world";
import {
  ensureSystemFolder as findSystemFolder,
  listSlotOn,
  shareFolderWithSystemSlot as shareFolder,
} from "./listedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const CREATE_PATH = "/containers/with-metadata-document";
const PROJECTIONS_PATH = "/containers/writer-projections/query";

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

    const [second, edited] = await world.newPreparedDevice(alice, (device) =>
      lies ? listSlotOn(device, slot, shared.id) : () => 0,
    );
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

    const [second, edited] = await world.newPreparedDevice(alice, (device) =>
      lies ? listSlotOn(device, slot, shared.id) : () => 0,
    );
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
  let isWithheld = true;
  let refused = 0;
  const [second] = await world.newPreparedDevice(
    alice,
    ({ transport }) =>
      transport.overrideResponses(
        ({ path }) => isWithheld && path === PROJECTIONS_PATH,
        () => {
          refused += 1;
          return Response.json({ error: "unavailable" }, { status: 503 });
        },
      ),
    { persistent: true },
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
