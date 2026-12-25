import { afterEach, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// The slot a first launch derives for a system folder, and the one every
// install uploads it on. Opaque to the SDK and the API alike.
type SystemSlot = NonNullable<ContainerNode["systemSlot"]>;
const EARLIER_SLOT: SystemSlot =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CURRENT_SLOT: SystemSlot =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CREATE_PATH = "/containers/with-metadata-document";

/** The first install of an account and another one, neither with a system folder. */
async function twoInstalls(on: World) {
  const alice = await on.register("alice");
  const first = alice.devices[0];
  if (!first) throw new Error("alice has no device");
  return { first, second: await on.newDevice(alice) };
}

/** A folder that `device` makes for itself on the earlier slot, with a document. */
async function makeLocalCopy(device: Device, text: string) {
  const tree = await device.tree();
  const copy = await tree.ensureSystemContainer(EARLIER_SLOT, "Contacts", {
    deferRemoteBootstrap: true,
    deferRemoteSync: true,
  });
  if (!copy) throw device.failure("could not make its local copy");
  const note = device.sdk.documents.open({
    containerId: copy.id,
    localId: crypto.randomUUID(),
  });
  await note.setText(text);
  return { copy, note };
}

// Two installs of one account each find it without a system folder and
// upload their own. Because both upload the one current slot, the API's slot
// index decides: it takes the first and refuses the second, whose copy then
// folds into the account's folder with the documents it holds. The folds
// here are of two copies with different ids, as a first launch's copy (made
// on the earlier slot, and moved) and another install's always are.
test("two installs that upload a system folder on one slot end in one folder", async () => {
  world = await World.create();
  const { first: firstLaunch, second } = await twoInstalls(world);
  const firstTree = await firstLaunch.tree();
  const secondTree = await second.tree();

  // The first launch's copy, made on the earlier slot, with a document.
  const { copy: local, note } = await makeLocalCopy(
    firstLaunch,
    "made before the account had the folder",
  );
  await firstLaunch.idle();
  expect(note.getSnapshot().documentId).toBeNull();

  // It lists the account, which has no such folder, and uploads its copy on
  // the current slot. The upload is still on its way when the second install,
  // which also found none, uploads its own.
  expect(
    await firstTree.refreshRootLane({
      confirmRootChildListing: true,
      includeActiveRootChildLane: true,
    }),
  ).toBe(true);
  const inFlight = firstLaunch.transport.hold(
    "before-request",
    (request) => request.method === "POST" && request.path === CREATE_PATH,
  );
  const moved = await firstTree.ensureSystemContainer(
    CURRENT_SLOT,
    "Contacts",
    { deferRemoteBootstrap: true, localCopyId: local.id },
  );
  expect(moved).toMatchObject({ id: local.id, systemSlot: CURRENT_SLOT });
  const upload = await inFlight.wait();
  // The folder it made on the earlier slot, under the same id, on the
  // current slot.
  expect(upload.body).toMatchObject({ systemSlot: CURRENT_SLOT });
  expect(JSON.stringify(upload.body)).toContain(local.id);

  const accountFolder = await secondTree.ensureSystemContainer(
    CURRENT_SLOT,
    "Contacts",
  );
  if (!accountFolder) throw second.failure("could not upload its folder");
  await second.idle();
  expect(accountFolder.id).not.toBe(local.id);
  expect(accountFolder.syncState.status).not.toBe("local-only");

  // The first launch's upload arrives second. The API holds one folder per
  // slot, so it refuses it, and the copy folds into the account's folder.
  inFlight.release();
  const copies = () =>
    firstTree
      .getSnapshot()
      .nodes.filter((node) => node.systemSlot === CURRENT_SLOT);
  await until(async () => {
    await firstLaunch.idle();
    const held = copies();
    return held.length === 1 && held[0]?.id === accountFolder.id;
  }, "the first launch's copy to fold into the account's folder");
  expect(upload.status).toBe(409);
  expect(upload.responseBody).toMatchObject({ systemSlotTaken: true });
  expect(
    firstTree
      .getSnapshot()
      .nodes.filter((node) => node.systemSlot === EARLIER_SLOT),
  ).toEqual([]);

  // The document came with the fold, and reaches the other install.
  await until(async () => {
    await firstLaunch.idle();
    return note.getSnapshot().documentId !== null;
  }, "the first launch's document to upload");
  const documentId = note.getSnapshot().documentId;
  if (!documentId) throw new Error("the document has no id");
  await until(
    async () =>
      (await readText(second, {
        containerIds: [accountFolder.id],
        documentId,
      })) === "made before the account had the folder",
    "the second install to read the folded document",
  );
  expect(
    secondTree
      .getSnapshot()
      .nodes.filter((node) => node.systemSlot === CURRENT_SLOT)
      .map((node) => node.id),
  ).toEqual([accountFolder.id]);
  expectNoSecurityIncidents(world);
}, 60_000);

// The account has its folder already when this install, which made its own on
// the earlier slot before it could derive the current one, gets to see it.
test("a first launch's folder folds into the one that the account has", async () => {
  world = await World.create();
  const { first, second } = await twoInstalls(world);
  const accountFolder = await (await first.tree()).ensureSystemContainer(
    CURRENT_SLOT,
    "Contacts",
  );
  if (!accountFolder) throw first.failure("could not upload its folder");
  await first.idle();

  const tree = await second.tree();
  const { copy, note } = await makeLocalCopy(
    second,
    "made before the folder was listed",
  );

  // The copy stays until the folder's name is read, which proves its role.
  const nodeIds = () => tree.getSnapshot().nodes.map((node) => node.id);
  await until(async () => {
    await second.idle();
    return nodeIds().includes(accountFolder.id);
  }, "the second install to list the account's folder");
  await until(async () => {
    await second.idle();
    await tree.ensureSystemContainer(CURRENT_SLOT, "Contacts", {
      deferRemoteSync: true,
      localCopyId: copy.id,
    });
    return !nodeIds().includes(copy.id);
  }, "the copy to fold into the account's folder");
  expect(nodeIds()).toContain(accountFolder.id);

  await until(async () => {
    await second.idle();
    return note.getSnapshot().documentId !== null;
  }, "the document to upload from the account's folder");
  const documentId = note.getSnapshot().documentId;
  if (!documentId) throw new Error("the document has no id");
  await until(
    async () =>
      (await readText(first, {
        containerIds: [accountFolder.id],
        documentId,
      })) === "made before the folder was listed",
    "the first install to read the folded document",
  );
  expectNoSecurityIncidents(world);
}, 60_000);
