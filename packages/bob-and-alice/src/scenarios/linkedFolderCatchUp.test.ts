import { afterEach, expect, test } from "bun:test";
import { attachAndBind, readAttachmentText } from "../harness/attachments";
import type { Device } from "../harness/device";
import { readDocument } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import {
  type Folder,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** A document in two folders. Alice can open only the first, Bob the second. */
async function documentInTwoFolders(current: World) {
  const owner = await current.register("owner");
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const carol = await current.register("carol");
  for (const member of [alice, bob, carol])
    await current.addToOrganization(owner, member);
  const root = current.root(owner);
  const first = await current.createFolder(owner, root, "First");
  const second = await current.createFolder(owner, root, "Second");
  const document = await current.createDocument(owner, first, "v1");
  await current.linkDocument(owner, document, second);
  await current.shareWithUser(owner, first, alice);
  await current.shareWithUser(owner, second, bob);
  await expectAccess(current, document);
  return { alice, bob, carol, document, first, owner, root, second };
}

/** Lets `guest` into `folder` and out again, which gives it a new key. */
async function letInAndOut(
  current: World,
  owner: User,
  folder: Folder,
  guest: User,
) {
  const before = await current.keyEpoch(owner, folder);
  await current.shareWithUser(owner, folder, guest);
  await current.revoke(owner, folder, guest);
  expect(await current.keyEpoch(owner, folder)).toBe(before + 1);
}

/** Whether the API serves `folder` to `device` with its keys or without. */
async function servedWithKeys(
  device: Device,
  { documentId }: SharedDocument,
  folder: Folder,
): Promise<boolean | undefined> {
  const served = await device.sdk.documents
    .workflowRuntime()
    .apiClient.getDocumentWriterProjection(documentId);
  const names = (paths?: readonly { containerId: string }[]) =>
    paths?.some(({ containerId }) => containerId === folder.id);
  if (names(served?.authorizingContainerPaths)) return true;
  return names(served?.linkedContainerPublicPaths) ? false : undefined;
}

// A device compares both folders of the document with what it last knew of them.
// After several changes it must be able to follow them from there, also for a
// folder that its user cannot open.
for (const opensBoth of [true, false]) {
  const which = opensBoth ? "a folder" : "a folder it cannot open";
  test(`an edit made offline is sent after ${which} changed four times`, async () => {
    world = await World.create();
    const { alice, carol, document, first, owner, second } =
      await documentInTwoFolders(world);
    const writer = opensBoth ? owner : alice;
    // The owner's first device makes the changes, so it is never behind.
    const device = opensBoth ? await world.newDevice(owner) : alice.devices[0];
    if (!device) throw new Error("Expected a device that falls behind");
    await world.editDocument(writer, document, "v2", device);
    expect(await servedWithKeys(device, document, second)).toBe(opensBoth);

    const store = await readDocument(device, world.documentRef(document));
    if (!store) throw device.failure("cannot open the document");
    await device.idle();
    device.setOnline(false);
    store.updateRuntime(device.sdk.documents.workflowRuntime(first.id));
    await store.setText("v3, written offline");
    await letInAndOut(world, owner, second, carol);
    await letInAndOut(world, owner, second, carol);

    device.setOnline(true);
    store.updateRuntime(device.sdk.documents.workflowRuntime(first.id));
    await store.requestRemoteSyncAndWait(new AbortController().signal);
    await device.idle();
    expect(await device.queuedDocumentUpdates(document.documentId)).toEqual([]);
    world.model.edit(document.documentId, writer.userId, "v3, written offline");
    await expectAccess(world, document);
    expectNoSecurityIncidents(world);
  }, 240_000);
}

// A new device knows nothing yet. Its sync loads a folder before it has read the
// document, so that folder is the first thing it can compare.
test("new devices edit, attach, and link right after somebody was removed", async () => {
  world = await World.create();
  const { alice, bob, carol, document, first, owner, root, second } =
    await documentInTwoFolders(world);
  for (const [user, folder] of [
    [alice, first],
    [bob, second],
    [owner, second],
  ] as const) {
    await letInAndOut(world, owner, second, carol);
    const device = await world.newDevice(user);
    await device.holdFolder(folder.id);
    await device.idle();
    await world.editDocument(user, document, `by ${device.label}`, device);
    const store = await readDocument(device, world.documentRef(document));
    if (!store) throw device.failure("cannot open the document");
    await attachAndBind(
      device,
      store,
      document.documentId,
      `${user.name}.txt`,
      `attached by ${user.name}`,
    );
    await expectAccess(world, document);
    for (const reader of [alice, bob]) {
      const [held] = reader.devices;
      if (!held) throw new Error(`${reader.name} has no device`);
      expect(
        await readAttachmentText(held, world, document, `${user.name}.txt`),
      ).toBe(`attached by ${user.name}`);
    }
  }

  const third = await world.createFolder(owner, root, "Third");
  await letInAndOut(world, owner, second, carol);
  const device = await world.newDevice(owner);
  await device.holdFolder(third.id);
  await device.idle();
  await world.linkDocument(owner, document, third, device);
  await letInAndOut(world, owner, second, carol);
  await world.unlinkDocument(owner, document, first);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 300_000);
