import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { pairNewDevice } from "../harness/pairing";
import { until } from "../harness/until";
import { World } from "../harness/world";
import type { User } from "../harness/worldTypes";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Has `remover` remove a new phone of `user`. The removal is committed, and
 * then the server fails every request that the rotation of the user's own groups
 * needs. Ends the outage, and returns the groups left on the old key.
 */
async function removePhoneWithoutRotation(
  current: World,
  user: User,
  remover: Device,
): Promise<readonly string[]> {
  const phone = await current.restartDevice(
    user,
    await current.newDevice(user),
  );
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  const groupIds = await loadBuiltinGroupIds(remover);

  let outage = true;
  remover.transport.overrideResponses(
    (request) =>
      outage &&
      (request.method === "POST" || request.path.includes("/principals/")),
    () => new Response("unavailable", { status: 503 }),
  );
  expect(await remover.sdk.devices.remove(phoneId)).toEqual({
    personalOrgRotated: false,
    status: "removed",
    thisInstall: false,
  });
  for (const groupId of groupIds)
    expect(await readMemberKeyEpoch(remover, groupId, user.userId)).toBe(1);
  outage = false;
  return groupIds;
}

function untilRotated(
  device: Device,
  user: User,
  groupIds: readonly string[],
): Promise<void> {
  return until(async () => {
    for (const groupId of groupIds) {
      const epoch = await readMemberKeyEpoch(device, groupId, user.userId);
      if (epoch !== 2) return false;
    }
    return true;
  }, `${device.label} to rotate Admins and Members to the new key`);
}

test("the install that removed a device finishes the rotation after a restart", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const groupIds = await removePhoneWithoutRotation(world, alice, laptop);
  const restarted = await world.restartDevice(alice, laptop);
  await untilRotated(restarted, alice, groupIds);
  await restarted.idle();

  // Later starts look once, and a look that finds nothing costs two reads:
  // docs/sync/request-budgets.md#checks-for-stale-keys.
  const history = restarted.transport.history;
  const before = history.length;
  const settled = await world.restartDevice(alice, restarted);
  const looks = () =>
    history
      .slice(before)
      .map(({ method, path }) => `${method} ${path}`)
      .filter((request) =>
        /\/(principals|auth\/device-states)\//.test(request),
      );
  await until(
    () => looks().some((request) => request.includes("/principals/")),
    "the next start to look for stale groups",
  );
  await settled.idle();
  const organizationId =
    settled.sdk.runtime.input().auth.defaultOrganizationId ?? "";
  expect(looks()).toEqual([
    expect.stringMatching(
      new RegExp(`^GET /auth/device-states/${alice.userId}`),
    ),
    expect.stringMatching(
      new RegExp(`^GET /principals/organization/${organizationId}/policy`),
    ),
  ]);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a paired install without root keys finishes its own removal after a restart", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const tablet = await pairNewDevice(world, alice, laptop, "alice-tablet");
  const groupIds = await removePhoneWithoutRotation(world, alice, tablet);
  // Nobody else can finish it.
  laptop.setOnline(false);
  const restarted = await world.restartDevice(alice, tablet);
  expect(restarted.sdk.identity.signingKeyPair).toBeNull();
  await untilRotated(restarted, alice, groupIds);
  expectNoSecurityIncidents(world);
}, 180_000);

test("the install that removed a device finishes the rotation after a reload", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const groupIds = await removePhoneWithoutRotation(world, alice, laptop);
  const reloaded = await world.reloadDevice(alice, laptop);
  await untilRotated(reloaded, alice, groupIds);
  expectNoSecurityIncidents(world);
}, 180_000);
