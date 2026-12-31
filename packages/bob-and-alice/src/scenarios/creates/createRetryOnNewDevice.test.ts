import { afterEach, expect, test } from "bun:test";
import {
  expectNoSecurityIncidents,
  pendingWriteSummariesFor,
} from "../../harness/expectations";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import {
  expectRetryConverged,
  loseCommittedCreate,
} from "./createRetryAfterPeerChange.testUtils";
import {
  isPost,
  loseCommittedFolderCreate,
} from "./folderCreateResponseLoss.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Bob's new device, whose app has just loaded a folder that Alice created and
 * shared with a group of his. Nothing else there has read the folder, the
 * group or the people in it.
 */
async function newDeviceInSharedFolder(current: World) {
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  await current.addToOrganization(alice, bob);
  const team = await current.createGroup(alice, "Team");
  await current.addToGroup(alice, team, bob);
  const shared = await current.createFolder(
    alice,
    current.root(alice),
    "Shared",
  );
  await current.shareWithGroup(alice, shared, team, "write");
  const device = await current.newDevice(bob, { persistent: true });
  await device.holdFolder(shared.id);
  return { bob, device, shared };
}

// The adoption asks who created the note, not what this device has seen
// before, so a folder that only the app has loaded does not stand in its way.
test.each([
  ["an edit queued behind it", false],
  ["only its committed seed", true],
] as const)(
  "a note with %s is adopted on a new device that has only loaded its folder",
  async (_queued, seedOnly) => {
    world = await World.create();
    const { bob, device, shared } = await newDeviceInSharedFolder(world);
    const lost = await loseCommittedCreate(
      world,
      bob,
      shared,
      seedOnly,
      device,
    );

    lost.reconnect();
    device.setOnline(true);
    lost.store.updateRuntime(device.sdk.documents.workflowRuntime(shared.id));
    await lost.store.requestRemoteSyncAndWait(new AbortController().signal);
    await device.idle();
    const creates = device.transport.history.filter(isPost("/documents"));
    expect(creates.map(({ errorCode }) => errorCode)).toContain(
      "document_manifest_already_exists",
    );
    await expectRetryConverged(world, bob, lost, device, [shared]);
  },
  240_000,
);

// A listing may name the folder before the create is sent again. It settles
// nothing either: the device reads the folder's signed state first.
test("a folder is adopted on a new device that has only loaded the folder above it", async () => {
  world = await World.create();
  const { device, shared } = await newDeviceInSharedFolder(world);
  const lost = await loseCommittedFolderCreate(device, shared.id, "Sub");
  const isPending = async () =>
    (await pendingWriteSummariesFor(device, lost.folderId, "container"))
      .length > 0;
  const hasReadSignedState = () =>
    device.transport.history
      .filter(isPost("/containers/writer-projections/query"))
      .some(({ body }) => JSON.stringify(body).includes(lost.folderId));
  expect(await isPending()).toBe(true);
  expect(hasReadSignedState()).toBe(false);

  lost.reconnect();
  device.setOnline(true);
  const tree = await device.tree();
  tree.requestSync();
  await until(
    async () => !(await isPending()),
    "the new device to adopt its folder",
  );
  await device.idle();
  expect(hasReadSignedState()).toBe(true);
  expect(device.failedLanes()).toEqual([]);
  const { nodes } = tree.getSnapshot();
  const node = nodes.find(({ id }) => id === lost.folderId);
  expect(node?.parentId).toBe(shared.id);
  expectNoSecurityIncidents(world);
}, 240_000);
