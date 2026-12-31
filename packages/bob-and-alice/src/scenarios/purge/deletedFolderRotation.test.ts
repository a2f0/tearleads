import { afterEach, expect, test } from "bun:test";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../../harness/groupKeyEpochs";
import { letADayPassSinceKeyLooks } from "../../harness/sharedRotationRuns";
import { until } from "../../harness/until";
import { type User, World } from "../../harness/world";
import {
  deleteFolder,
  firstDevice,
  folderOfGroup,
  memberOf,
} from "./deletedFolder.testUtils";

keepPersistentDeviceBacking(
  "restarts enrolled devices and rewinds key-look timestamps via SQL",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** `user` loses a phone, and removes it on the laptop. */
async function removePhone(world: World, user: User) {
  const laptop = await world.restartDevice(user);
  const phone = await world.restartDevice(user, await world.newDevice(user));
  const sessions = await phone.sdk.session.listSessions();
  const phoneId = sessions.find(({ isCurrent }) => isCurrent)?.deviceId;
  if (!phoneId) throw new Error("expected the phone's id");
  const outcome = await laptop.sdk.devices.remove(phoneId);
  user.devices.splice(user.devices.indexOf(phone), 1);
  phone.dispose();
  return outcome;
}

test("a lost phone is shut out of an organization with a deleted folder", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const groups = await loadBuiltinGroupIds(firstDevice(alice));
  const folder = await world.createFolder(alice, world.root(alice), "Gone");
  const members = { id: groups[1], name: "Members" };
  await world.shareWithGroup(alice, folder, members, "write");
  await deleteFolder(firstDevice(alice), folder);

  expect(await removePhone(world, alice)).toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  for (const group of groups) {
    const laptop = firstDevice(alice);
    expect(await readMemberKeyEpoch(laptop, group, alice.userId)).toBe(2);
  }
  expectNoSecurityIncidents(world);
}, 300_000);

test("a member's lost phone is shut out of a group with a deleted folder", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const bob = await memberOf(world, alice, "bob");
  const { folder, team } = await folderOfGroup(world, alice, bob, "Gone");
  await deleteFolder(firstDevice(alice), folder);

  await removePhone(world, bob);
  const laptop = firstDevice(alice);
  letADayPassSinceKeyLooks(laptop);
  const restarted = await world.restartDevice(alice, laptop);
  await until(
    async () =>
      (await readMemberKeyEpoch(restarted, team.id, bob.userId)) === 2,
    "alice to rotate Team to Bob's new key past the deleted folder",
    90_000,
  );
  await restarted.idle();
  expectNoSecurityIncidents(world);
}, 300_000);
