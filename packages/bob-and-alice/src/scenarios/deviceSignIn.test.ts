import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { documentWrite, type ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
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

test("an enrolled install's edits are signed by its device and read by others", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "base");
  await world.shareWithUser(alice, folder, bob);
  await expectAccess(world, document);

  // Alice's install enrolled after its first sign-in; restarted, it signs in
  // with its device key and signs what it writes with that key.
  const laptop = await world.restartDevice(alice);
  const { deviceId } = await currentSession(laptop);
  expect(deviceId).not.toBeNull();
  const store = await readDocument(laptop, world.documentRef(document));
  if (!store) throw new Error("Expected Alice's document");
  const write = laptop.transport.hold(
    "after-response",
    documentWrite(document.documentId),
  );
  await store.setText("signed by a device");
  const committed = await write.wait();
  write.release();
  expect(committed.status).toBe(200);
  const names = outgoingWriterDeviceNames(committed);
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    expect(name.startsWith(`device:${deviceId}:`)).toBe(true);
  }
  await laptop.idle();

  // Bob verifies the header under Alice's device chain; a second install of
  // Alice's, which signs with the root key, does too.
  const [bobDevice] = bob.devices;
  if (!bobDevice) throw new Error("bob has no device");
  await until(
    async () =>
      (await readText(bobDevice, world?.documentRef(document) ?? never())) ===
      "signed by a device",
    "bob reads the device-signed edit",
  );
  const phone = await world.newDevice(alice);
  await until(
    async () =>
      (await readText(phone, world?.documentRef(document) ?? never())) ===
      "signed by a device",
    "alice's other install reads the device-signed edit",
  );
  expectNoSecurityIncidents(world);
}, 240_000);

function never(): never {
  throw new Error("the world ended");
}

function outgoingWriterDeviceNames(request: ObservedRequest): string[] {
  const { body } = request;
  if (
    typeof body !== "object" ||
    body === null ||
    !("outgoingUpdates" in body) ||
    !Array.isArray(body.outgoingUpdates)
  ) {
    throw new Error("Expected an outgoing sync request");
  }
  return body.outgoingUpdates.map((update: unknown) => {
    const header =
      typeof update === "object" && update !== null && "writeHeader" in update
        ? update.writeHeader
        : null;
    if (
      typeof header !== "object" ||
      header === null ||
      !("writerDeviceId" in header) ||
      typeof header.writerDeviceId !== "string"
    ) {
      throw new Error("Expected a write header with a device name");
    }
    return header.writerDeviceId;
  });
}

test("an enrolled install shares, edits, and revokes like any other", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const root = world.root(alice);
  // From here Alice's install signs its events and headers with its device
  // key. Policy states it signs are still the root key's.
  const laptop = await world.restartDevice(alice);
  expect((await currentSession(laptop)).deviceId).not.toBeNull();

  const group = await world.createGroup(alice, "Readers");
  await world.addToGroup(alice, group, bob);
  await world.addToGroup(alice, group, carol);
  const folder = await world.createFolder(alice, root, "Shared");
  const document = await world.createDocument(alice, folder, "base");
  await world.shareWithGroup(alice, folder, group, "write");
  await expectAccess(world, document);

  await world.editDocument(alice, document, "edited by a device");
  await expectAccess(world, document);
  await world.editDocument(bob, document, "edited by bob");
  await expectAccess(world, document);

  // Removing a member rotates the folder's key, which the device signs.
  await world.removeFromGroup(alice, group, carol);
  await world.editDocument(alice, document, "after the rotation");
  await expectAccess(world, document);
  await world.revoke(alice, folder, group);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 300_000);

test("a removed device loses its session and its device key", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "base");
  await world.shareWithUser(alice, folder, bob);

  // Two installs of Alice's, each signed in with its own device key.
  const laptop = await world.restartDevice(alice);
  const phone = await world.restartDevice(alice, await world.newDevice(alice));
  const laptopId = (await currentSession(laptop)).deviceId;
  const phoneId = (await currentSession(phone)).deviceId;
  if (!laptopId || !phoneId) throw new Error("expected device sessions");
  expect(await laptop.sdk.devices.list()).toMatchObject([
    { deviceId: laptopId, isThisInstall: true },
    { deviceId: phoneId, isThisInstall: false },
  ]);

  await expect(laptop.sdk.devices.remove(phoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  expect(await laptop.sdk.devices.list()).toMatchObject([
    { deviceId: laptopId, isThisInstall: true },
  ]);
  // The API ended the phone's session with the removal. The laptop's stands.
  const remaining = await laptop.sdk.session.listSessions();
  expect(remaining.map((session) => session.deviceId)).not.toContain(phoneId);
  expect((await currentSession(laptop)).deviceId).toBe(laptopId);

  // The laptop keeps working under its device key, and Bob keeps reading.
  await world.editDocument(alice, document, "after the removal", laptop);
  const [bobDevice] = bob.devices;
  if (!bobDevice) throw new Error("bob has no device");
  await until(
    async () =>
      (await readText(bobDevice, world?.documentRef(document) ?? never())) ===
      "after the removal",
    "bob reads the laptop's edit",
  );

  // The phone's device key no longer signs in and does NOT silently fall back
  // to the root key (#3580).
  await expect(world.restartDevice(alice, phone)).rejects.toThrow(
    "could not log in after restart",
  );
  alice.devices.splice(alice.devices.indexOf(phone), 1);
  expectNoSecurityIncidents(world);
}, 300_000);

function overrideDeviceStatePut(
  device: Device,
  maxOverrides: number,
  status: number,
  body: Record<string, string>,
): () => number {
  let count = 0;
  device.transport.overrideResponses(
    (req) => req.method === "PUT" && req.path === "/auth/device-state",
    () => {
      if (count >= maxOverrides) return null;
      count += 1;
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      });
    },
  );
  return () => count;
}

test("a failed initial enrollment retries in the same session, and a permanent refusal does not", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("alice has no device");

  // Case 1a: initial PUT /auth/device-state fails transiently (503). Without
  // toggling the network or signing in again, the 5-second backoff timer
  // retries automatically in the same session and enrolls the second install.
  const backoffPhone = await world.openBlankDevice("alice-enroll-backoff");
  try {
    const failures = overrideDeviceStatePut(backoffPhone, 1, 503, {
      error: "temporary outage",
    });
    await backoffPhone.sdk.identity.setKeyPairs(alice.keys);
    expect(await backoffPhone.sdk.session.login()).toBe(true);
    expect(failures()).toBe(1);
    expect((await laptop.sdk.devices.list()).length).toBe(1);

    await until(
      async () => (await laptop.sdk.devices.list()).length === 2,
      "transiently failed enrollment to complete on backoff timer",
    );
    expect(
      (await backoffPhone.sdk.devices.list()).some(
        (device) => device.isThisInstall,
      ),
    ).toBe(true);
  } finally {
    backoffPhone.dispose();
  }

  // Case 1b: initial PUT /auth/device-state fails transiently (503), then
  // connectivity drops and returns before the 5-second timer elapses ->
  // deferred enrollment retries immediately on network return.
  const transientPhone = await world.openBlankDevice("alice-enroll-retry");
  try {
    const failures = overrideDeviceStatePut(transientPhone, 1, 503, {
      error: "temporary outage",
    });
    await transientPhone.sdk.identity.setKeyPairs(alice.keys);
    expect(await transientPhone.sdk.session.login()).toBe(true);
    expect(failures()).toBe(1);
    expect((await laptop.sdk.devices.list()).length).toBe(2);

    transientPhone.sdk.network.setOnline(false);
    transientPhone.sdk.network.setOnline(true);

    await until(
      async () => (await laptop.sdk.devices.list()).length === 3,
      "transiently failed enrollment to complete on network return",
    );
    expect(
      (await transientPhone.sdk.devices.list()).some(
        (device) => device.isThisInstall,
      ),
    ).toBe(true);
  } finally {
    transientPhone.dispose();
  }

  // Case 2: initial PUT /auth/device-state gets a permanent 403 refusal.
  // A network return does not retry it (bounded timer silence is covered by
  // `engineEnrollmentRetry.test.ts`).
  const refusedPhone = await world.openBlankDevice("alice-enroll-refused");
  try {
    const attempts = overrideDeviceStatePut(
      refusedPhone,
      Number.POSITIVE_INFINITY,
      403,
      { code: "forbidden", error: "permanent refusal" },
    );
    await refusedPhone.sdk.identity.setKeyPairs(alice.keys);
    expect(await refusedPhone.sdk.session.login()).toBe(true);
    expect(attempts()).toBe(1);

    refusedPhone.sdk.network.setOnline(false);
    refusedPhone.sdk.network.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(attempts()).toBe(1);
    expect((await laptop.sdk.devices.list()).length).toBe(3);
  } finally {
    refusedPhone.dispose();
  }

  expectNoSecurityIncidents(world);
}, 240_000);
