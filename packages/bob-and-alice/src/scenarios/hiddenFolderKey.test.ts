import { afterEach, expect, test } from "bun:test";
import { expectAccess } from "../harness/expectations";
import { World } from "../harness/world";
import {
  firstDevice,
  folderOfGroup,
  folderWithBobsKey,
  hideFolder,
  leftOutNotices,
  memberOf,
  writesOf,
} from "./purge/deletedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const incidentOf = (incident: unknown) => {
  if (typeof incident !== "object" || incident === null) return null;
  return [Reflect.get(incident, "code"), Reflect.get(incident, "objectId")];
};

test("a server alone cannot keep a folder out of a removal", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await memberOf(world, alice, "bob");
  const { folder, team } = await folderOfGroup(world, alice, bob, "Hidden");
  const document = await world.createDocument(alice, folder, "before");
  await expectAccess(world, document);
  const keyEpoch = await world.keyEpoch(alice, folder);

  const showAgain = await hideFolder(folder);
  await expect(world.removeFromGroup(alice, team, bob)).rejects.toThrow(
    "does not show who deleted it",
  );
  expect((await leftOutNotices(firstDevice(alice))).messages).toEqual([]);
  await showAgain();

  await world.removeFromGroup(alice, team, bob);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await expectAccess(world, document);
}, 300_000);

test("nothing is written to a hidden folder before it has a new key", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const laptop = firstDevice(alice);

  const current = world;
  const first = await writesOf(laptop, () =>
    current.editDocument(alice, document, "after Bob left"),
  );
  expect(first).toEqual(["new folder key 200", "text 200"]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  expect(await world.bundleKeyEpochs(alice, document)).toEqual([keyEpoch + 1]);
  expect(laptop.incidents.map(incidentOf)).toEqual([["rollback", folder.id]]);

  // The folder can be used as any other from then on.
  const next = await writesOf(laptop, () =>
    current.editDocument(alice, document, "once more"),
  );
  expect(next).toEqual(["text 200"]);
  expect(laptop.incidents).toHaveLength(1);
  await expectAccess(world, document);
}, 300_000);

test("a document made in a hidden folder is sealed for its new key", async () => {
  world = await World.create();
  const { alice, folder, keyEpoch } = await folderWithBobsKey(world);
  const document = await world.createDocument(alice, folder, "after Bob left");
  expect(await world.bundleKeyEpochs(alice, document)).toEqual([keyEpoch + 1]);
  await expectAccess(world, document);
}, 300_000);

test("a hidden folder gets a new key before it is shared", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const carol = await memberOf(world, alice, "carol");
  await world.shareWithUser(alice, folder, carol);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await expectAccess(world, document);
}, 300_000);
