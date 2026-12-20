import { afterEach, expect, test } from "bun:test";
import { flushEnginePersonalOrgRotation } from "@tearleads/client-sdk/engine-workflows";
import { shellByClient } from "../harness/engineDeviceSyncControl";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { type User, World } from "../harness/world";
import {
  deleteFolder,
  firstDevice,
  folderOfGroup,
  memberOf,
} from "./deletedFolder.testUtils";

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
  world = await World.create();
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
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await memberOf(world, alice, "bob");
  const { folder, team } = await folderOfGroup(world, alice, bob, "Gone");
  await deleteFolder(firstDevice(alice), folder);

  await removePhone(world, bob);
  // No device does this by itself yet: engine-cutover-gaps.md, entry 2.
  const laptop = firstDevice(alice);
  const shell = shellByClient.get(laptop.engine);
  if (!shell) throw new Error("expected the laptop's shell");
  const rotated = await flushEnginePersonalOrgRotation(laptop.engine, shell, {
    apiBaseUrl: laptop.apiOrigin,
    includeAllMembers: true,
    organizationId: laptop.organizationId,
  });
  expect(rotated).toBe(true);
  expect(await readMemberKeyEpoch(laptop, team.id, bob.userId)).toBe(2);
  expectNoSecurityIncidents(world);
}, 300_000);
