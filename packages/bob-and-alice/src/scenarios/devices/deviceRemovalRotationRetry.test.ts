import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../../harness/groupKeyEpochs";
import { pairNewDevice } from "../../harness/pairing";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import type { User } from "../../harness/worldTypes";

keepPersistentDeviceBacking(
  "restarts and reloads enrolled devices across retry rounds",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Signs `user` in on a new phone, and returns its device ID. */
async function addPhone(current: World, user: User): Promise<string> {
  const phone = await current.restartDevice(
    user,
    await current.newDevice(user),
  );
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  return phoneId;
}

/**
 * Has `remover` remove a new phone of `user`. The removal is committed, and
 * then the server fails every request that the rotation of the user's own groups
 * needs. Takes `remover` offline before the outage ends, so only its next start
 * can finish, and returns the groups left on the old key.
 */
async function removePhoneWithoutRotation(
  current: World,
  user: User,
  remover: Device,
): Promise<readonly string[]> {
  const phoneId = await addPhone(current, user);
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
  remover.setOnline(false);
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
  world = await World.create({ fastKeyRotation: true });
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
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const tablet = await pairNewDevice(world, alice, laptop, "alice-tablet");
  // Nobody else can finish it: online, the laptop would hear of the new key
  // and rotate before the tablet restarts.
  await laptop.idle();
  laptop.setOnline(false);
  const groupIds = await removePhoneWithoutRotation(world, alice, tablet);
  const restarted = await world.restartDevice(alice, tablet);
  expect(restarted.sdk.identity.signingKeyPair).toBeNull();
  await untilRotated(restarted, alice, groupIds);
  expectNoSecurityIncidents(world);
}, 180_000);

test("the install that removed a device finishes the rotation after a reload", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const groupIds = await removePhoneWithoutRotation(world, alice, laptop);
  const reloaded = await world.reloadDevice(alice, laptop);
  await untilRotated(reloaded, alice, groupIds);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a paired install finishes another one's removal when it signs in again", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const tablet = await pairNewDevice(world, alice, laptop, "alice-tablet");
  // Online, the tablet would hear of the new key and rotate before it restarts.
  await tablet.idle();
  tablet.setOnline(false);
  // The laptop stays closed from here on.
  const groupIds = await removePhoneWithoutRotation(world, alice, laptop);
  for (const groupId of groupIds)
    expect(await readMemberKeyEpoch(tablet, groupId, alice.userId)).toBe(1);
  const restarted = await world.restartDevice(alice, tablet);
  expect(restarted.sdk.identity.signingKeyPair).toBeNull();
  await untilRotated(restarted, alice, groupIds);
  expectNoSecurityIncidents(world);
}, 180_000);

/** Starts removing a new phone, and holds that one request at `phase`. */
async function holdPhoneRemoval(
  current: World,
  user: User,
  remover: Device,
  phase: "after-response" | "before-request",
) {
  const phoneId = await addPhone(current, user);
  const groupIds = await loadBuiltinGroupIds(remover);
  for (const groupId of groupIds)
    expect(await readMemberKeyEpoch(remover, groupId, user.userId)).toBe(1);
  const held = remover.transport.hold(
    phase,
    ({ method, path }) =>
      method === "PUT" && path.endsWith("/auth/device-state"),
  );
  const removal = remover.sdk.devices
    .remove(phoneId)
    .catch((error: unknown) => ({ error: String(error), status: "thrown" }));
  await held.wait();
  return { groupIds, held, phoneId, removal };
}

async function listsDevice(device: Device, deviceId: string): Promise<boolean> {
  const devices = await device.sdk.devices.list();
  return devices.some((listed) => listed.deviceId === deviceId);
}

test("a removal that the server took unheard is followed up after the app was closed", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const { groupIds, held, phoneId } = await holdPhoneRemoval(
    world,
    alice,
    laptop,
    "after-response",
  );
  // The app closes while the answer is on its way, and starts with its stored session.
  const reopened = await world.reloadDevice(alice, laptop);
  held.drop();
  await untilRotated(reopened, alice, groupIds);
  expect(await listsDevice(reopened, phoneId)).toBe(false);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a removal whose answer is lost is followed up without a restart", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const { groupIds, held, phoneId, removal } = await holdPhoneRemoval(
    world,
    alice,
    laptop,
    "after-response",
  );
  held.drop();
  // The user is told that it may be done, and the list says that it is.
  expect(await removal).toMatchObject({
    mayBeRemoved: true,
    status: "unavailable",
  });
  expect(await listsDevice(laptop, phoneId)).toBe(false);
  await untilRotated(laptop, alice, groupIds);
  expect(await laptop.sdk.devices.remove(phoneId)).toMatchObject({
    status: "unavailable",
  });
  expectNoSecurityIncidents(world);
}, 180_000);

test("a removal that never reached the server does no harm and can be repeated", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const { groupIds, held, phoneId } = await holdPhoneRemoval(
    world,
    alice,
    laptop,
    "before-request",
  );
  const reopened = await world.reloadDevice(alice, laptop);
  held.drop();
  expect(await listsDevice(reopened, phoneId)).toBe(true);
  for (const groupId of groupIds)
    expect(await readMemberKeyEpoch(reopened, groupId, alice.userId)).toBe(1);

  expect(await reopened.sdk.devices.remove(phoneId)).toMatchObject({
    status: "removed",
  });
  await untilRotated(reopened, alice, groupIds);
  expect(await listsDevice(reopened, phoneId)).toBe(false);
  expectNoSecurityIncidents(world);
}, 180_000);
