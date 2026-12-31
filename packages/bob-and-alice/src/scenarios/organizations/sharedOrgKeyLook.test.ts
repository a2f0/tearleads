import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { TEST_SHARED_KEY_ROTATION_TIMING } from "../../harness/engineDeviceSdk";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
  renewMemberKey,
} from "../../harness/groupKeyEpochs";
import { letADayPassSinceKeyLooks } from "../../harness/sharedRotationRuns";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import type { User } from "../../harness/worldTypes";

keepPersistentDeviceBacking(
  "restarts devices and reads/updates key-look rows via SQL",
);

const LINK_ORIGIN = "https://app.example.test";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function primary(user: User): Device {
  const [device] = user.devices;
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** Alice founds an organization. Bob administers it too, and Carol is a member. */
async function openOrganization(current: World) {
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const carol = await current.register("carol");
  await current.addToOrganization(alice, bob);
  await current.addToOrganization(alice, carol);
  const [adminsId, membersId] = await loadBuiltinGroupIds(primary(alice));
  current.model.addGroup(adminsId, [alice.userId]);
  await current.addToGroup(alice, { id: adminsId, name: "Admins" }, bob);
  // Alice vouches for Carol, so Bob has to know Alice, but not Carol.
  await primary(bob).sdk.userIdentities.verifyLink(
    await primary(alice).sdk.userIdentities.createLink(LINK_ORIGIN),
  );
  await primary(bob).sdk.organizations.loadDirectoryAndGroups();
  return { alice, bob, carol, membersId };
}

const chainReads = (device: Device) =>
  device.transport.history.filter(({ path }) =>
    path.startsWith("/auth/device-states/"),
  );

test("an administrator who did not found the organization rotates it, after an outage too", async () => {
  world = await World.create({ fastKeyRotation: true });
  const { alice, bob, carol, membersId } = await openOrganization(world);
  await renewMemberKey(world, carol, [alice, bob]);
  expect(
    await readMemberKeyEpoch(primary(carol), membersId, carol.userId),
  ).toBe(1);

  // Only Bob can do it from here on. The server fails the first read of
  // Carol's keys, which must not count as a look that found nothing.
  const offline = primary(bob);
  letADayPassSinceKeyLooks(offline);
  let failures = 0;
  offline.transport.overrideResponses(
    ({ path }) =>
      failures === 0 && path.startsWith(`/auth/device-states/${carol.userId}`),
    () => {
      failures += 1;
      return new Response("unavailable", { status: 503 });
    },
  );
  const admin = await world.restartDevice(bob, offline);
  await until(
    async () =>
      (await readMemberKeyEpoch(admin, membersId, carol.userId)) === 2,
    "bob to rotate Members to Carol's new key",
    90_000,
  );
  expect(failures).toBe(1);
  await admin.idle();

  // The look counts for a day. A start before that reads nobody's keys.
  const before = chainReads(admin).length;
  const settled = await world.restartDevice(bob, admin);
  await until(async () => {
    const status = await settled.engine.dispatch({ method: "syncStatus" });
    return (
      status.kind === "syncStatus" &&
      status.status.realtimeState === "acknowledged"
    );
  }, "restarted admin realtime connection to be acknowledged");
  await settled.idle();
  // Exceeds afterConnectMs + maxQuietWaitMs so a due look would have run and
  // read Carol's device chain.
  const quietWindowMs =
    TEST_SHARED_KEY_ROTATION_TIMING.afterConnectMs +
    TEST_SHARED_KEY_ROTATION_TIMING.maxQuietWaitMs +
    250;
  await Bun.sleep(quietWindowMs);
  await settled.idle();
  expect(
    chainReads(settled)
      .slice(before)
      .filter(({ path }) => !path.includes(bob.userId)),
  ).toEqual([]);

  expectNoSecurityIncidents(world);
}, 240_000);

test("an administrator who is online gives out new keys as soon as a member removed a device", async () => {
  world = await World.create({ fastKeyRotation: true });
  const { alice, bob, carol, membersId } = await openOrganization(world);
  const admin = primary(alice);
  // Once this look is over, the next one is a day away, or ten minutes after a change.
  const finishedLooks = () =>
    admin.storage.sql.all(
      'SELECT 1 FROM "organization_key_looks" WHERE "organization_id" = ?',
      [admin.organizationId],
    );
  await until(async () => finishedLooks().length > 0, "alice's look", 90_000);
  await admin.idle();
  expect(await readMemberKeyEpoch(admin, membersId, carol.userId)).toBe(1);

  await renewMemberKey(world, carol, [bob]);
  await until(
    async () =>
      (await readMemberKeyEpoch(admin, membersId, carol.userId)) === 2,
    "alice to rotate Members to Carol's new key",
    90_000,
  );
  expectNoSecurityIncidents(world);
}, 240_000);
