import { afterEach, expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import { readGrantedFolderIds } from "../../harness/groupKeyEpochs";
import { World } from "../../harness/world";
import {
  deleteFolder,
  firstDevice,
  folderOfGroup,
  leftOutNotices,
  memberOf,
} from "./deletedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Dave is still an admin of the folder that he deleted, so the group gives up its
// grant. Erin deleted hers as a member of a group that she has left since. That
// grant stays, and the user is told.
test("a group goes on changing after two of its folders were deleted", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await memberOf(world, alice, "bob");
  const carol = await memberOf(world, alice, "carol");
  const dave = await memberOf(world, alice, "dave");
  const erin = await memberOf(world, alice, "erin");
  const { folder: kept, team } = await folderOfGroup(world, alice, bob, "Kept");
  const root = world.root(alice);
  const gone = await world.createFolder(alice, root, "Gone");
  const archive = await world.createFolder(alice, root, "Archive");
  const later = await world.createFolder(alice, root, "Later");
  const document = await world.createDocument(alice, kept, "before");
  const laptop = firstDevice(alice);
  await world.shareWithGroup(alice, gone, team, "write");
  await world.shareWithGroup(alice, archive, team, "write");
  await (await laptop.tree()).shareWithUser(gone.id, dave.userId, "admin");
  const office = await world.createGroup(alice, "Office");
  await world.addToGroup(alice, office, erin);
  await world.shareWithGroup(alice, archive, office, "admin");
  await laptop.idle();
  await deleteFolder(firstDevice(dave), gone);
  await deleteFolder(firstDevice(erin), archive);
  // She is still in the group until this change is made.
  await world.removeFromGroup(alice, office, erin);
  expect(await readGrantedFolderIds(laptop, office.id)).toEqual([]);
  expect((await leftOutNotices(laptop)).messages).toEqual([]);

  await world.addToGroup(alice, team, carol);
  await world.shareWithGroup(alice, later, team, "write");

  const before = await world.keyEpoch(alice, kept);
  await world.removeFromGroup(alice, team, bob);
  expect(await world.keyEpoch(alice, kept)).toBe(before + 1);
  await world.editDocument(alice, document, "after Bob left");
  await expectAccess(world, document);
  const granted = await readGrantedFolderIds(laptop, team.id);
  expect(granted).toEqual([kept.id, archive.id, later.id].sort());

  const { messages } = await leftOutNotices(laptop);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("“Archive”");
  expect(messages[0]).not.toContain("“Gone”");
  const restarted = await world.restartDevice(alice);
  const shown = await leftOutNotices(restarted);
  expect(shown.messages).toEqual(messages);
  await shown.dismissAll();
  // The same folder is left out again, which is no news.
  await world.removeFromGroup(alice, team, carol);
  expect((await leftOutNotices(restarted)).messages).toEqual([]);
  expectNoSecurityIncidents(world);
}, 300_000);
