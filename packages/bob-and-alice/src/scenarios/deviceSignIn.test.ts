import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function currentSession(device: Device) {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  if (!current) throw new Error("the device has no current session");
  return current;
}

test("each install signs in with its own device key once it is enrolled", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("alice has no device");

  // The first sign-in answers the registration challenge with the root key;
  // enrollment then gives the install its own key.
  expect((await currentSession(laptop)).deviceId).toBeNull();
  const restarted = await world.restartDevice(alice, laptop);
  const laptopSession = await currentSession(restarted);
  expect(laptopSession.deviceId).not.toBeNull();

  // A second install of the same user is a different device.
  const phone = await world.newDevice(alice);
  expect((await currentSession(phone)).deviceId).toBeNull();
  const phoneSession = await currentSession(
    await world.restartDevice(alice, phone),
  );
  expect(phoneSession.deviceId).not.toBeNull();
  expect(phoneSession.deviceId).not.toBe(laptopSession.deviceId);

  expectNoSecurityIncidents(world);
}, 180_000);
