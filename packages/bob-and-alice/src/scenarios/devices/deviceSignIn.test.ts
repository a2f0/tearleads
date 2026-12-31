import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import { documentWrite, type ObservedRequest } from "../../harness/transport";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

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
  const alice = await world.register("alice", { persistent: true });
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("alice has no device");

  // The first sign-in answers the registration challenge with the root key. Its
  // session belongs to the device that the registration enrolled all the same.
  const firstSession = await currentSession(laptop);
  expect(firstSession.deviceId).not.toBeNull();
  const restarted = await world.restartDevice(alice, laptop);
  const laptopSession = await currentSession(restarted);
  expect(laptopSession.deviceId).toBe(firstSession.deviceId);

  // A second install of the same user is a different device, and enrolls itself.
  const phone = await world.newDevice(alice, { persistent: true });
  const enrollingSession = await currentSession(phone);
  expect(enrollingSession.deviceId).not.toBeNull();
  const phoneSession = await currentSession(
    await world.restartDevice(alice, phone),
  );
  expect(phoneSession.deviceId).toBe(enrollingSession.deviceId);
  expect(phoneSession.deviceId).not.toBe(laptopSession.deviceId);

  expectNoSecurityIncidents(world);
}, 180_000);

test("an enrolled install's edits are signed by its device and read by others", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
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
  const alice = await world.register("alice", { persistent: true });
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

async function openEnrolledPair(
  currentWorld: World,
  alice: Awaited<ReturnType<World["register"]>>,
) {
  const laptop = await currentWorld.restartDevice(alice);
  const phone = await currentWorld.restartDevice(
    alice,
    await currentWorld.newDevice(alice, { persistent: true }),
  );
  const laptopId = (await currentSession(laptop)).deviceId;
  const phoneId = (await currentSession(phone)).deviceId;
  if (!laptopId || !phoneId) throw new Error("expected device sessions");
  return { laptop, laptopId, phone, phoneId };
}

test("a removed device loses its session and its device key", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "base");
  await world.shareWithUser(alice, folder, bob);

  // Two installs of Alice's, each signed in with its own device key.
  const { laptop, laptopId, phone, phoneId } = await openEnrolledPair(
    world,
    alice,
  );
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

test("a removed install re-enrolls with fresh keys after an explicit root-key sign-in", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const folder = await world.createFolder(alice, world.root(alice), "Private");
  const document = await world.createDocument(alice, folder, "before removal");

  const { laptop, laptopId, phone, phoneId } = await openEnrolledPair(
    world,
    alice,
  );
  await expect(phone.sdk.devices.remove(phoneId)).resolves.toEqual({
    status: "removed",
    thisInstall: true,
  });
  await world.editDocument(alice, document, "after rotation", laptop);

  // Ordinary login fails closed because this install's stored enrollment is `removed`.
  expect(await phone.sdk.session.login()).toBe(false);

  // Explicitly signing back in with the root key re-enrolls the install with
  // fresh device keys (`allow_recovery_replacement = true`).
  const fingerprint = phone.sdk.identity.signingFingerprint;
  if (!fingerprint) throw new Error("expected root fingerprint");
  const challengeRes = await fetch(`${phone.transport.origin}/auth/challenge`, {
    body: JSON.stringify({ fingerprint }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  expect(challengeRes.status).toBe(200);
  const { challenge } = (await challengeRes.json()) as { challenge: string };
  expect(await phone.sdk.session.login(challenge)).toBe(true);

  const devicesAfter = await laptop.sdk.devices.list();
  expect(devicesAfter).toHaveLength(2);
  const reEnrolled = devicesAfter.find((d) => d.deviceId !== laptopId);
  if (!reEnrolled) throw new Error("expected re-enrolled device");
  expect(reEnrolled.deviceId).not.toBe(phoneId);

  const restartedPhone = await world.restartDevice(alice, phone);
  expect((await currentSession(restartedPhone)).deviceId).toBe(
    reEnrolled.deviceId,
  );
  await until(
    async () =>
      (await readText(
        restartedPhone,
        world?.documentRef(document) ?? never(),
      )) === "after rotation",
    "re-enrolled install reads post-rotation edit",
  );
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

async function withFailedEnrollmentDevice(
  currentWorld: World,
  alice: Awaited<ReturnType<World["register"]>>,
  input: {
    readonly body: Record<string, string>;
    readonly label: string;
    readonly maxOverrides: number;
    readonly status: number;
  },
  run: (device: Device, attempts: () => number) => Promise<void>,
) {
  const device = await currentWorld.openBlankDevice(input.label);
  try {
    const attempts = overrideDeviceStatePut(
      device,
      input.maxOverrides,
      input.status,
      input.body,
    );
    await device.sdk.identity.setKeyPairs(alice.keys);
    expect(await device.addDeviceSignIn()).toBe(true);
    expect(attempts()).toBe(1);
    await run(device, attempts);
  } finally {
    device.dispose();
  }
}

async function expectDeferredInstallEnrolls(
  laptop: Device,
  phone: Device,
  expectedCount: number,
  label: string,
) {
  await until(
    () =>
      phone.transport.history.some(
        (req) =>
          req.method === "PUT" &&
          req.path === "/auth/device-state" &&
          typeof req.status === "number" &&
          req.status >= 200 &&
          req.status < 300,
      ),
    label,
  );
  await until(
    async () =>
      (await phone.sdk.devices.list()).some((device) => device.isThisInstall),
    `${label} (local enrollment persisted)`,
  );
  expect((await laptop.sdk.devices.list()).length).toBe(expectedCount);
}

test("a failed initial enrollment retries in the same session, and a permanent refusal does not", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("alice has no device");

  // Case 1a: initial PUT /auth/device-state fails transiently (503). Without
  // toggling the network or signing in again, the 5-second backoff timer
  // retries automatically in the same session and enrolls the second install.
  await withFailedEnrollmentDevice(
    world,
    alice,
    {
      body: { error: "temporary outage" },
      label: "alice-enroll-backoff",
      maxOverrides: 1,
      status: 503,
    },
    async (backoffPhone) => {
      expect((await laptop.sdk.devices.list()).length).toBe(1);
      await expectDeferredInstallEnrolls(
        laptop,
        backoffPhone,
        2,
        "transiently failed enrollment to complete on backoff timer",
      );
    },
  );

  // Case 1b: initial PUT /auth/device-state fails transiently (503), then
  // connectivity drops and returns before the 5-second timer elapses ->
  // deferred enrollment retries immediately on network return.
  await withFailedEnrollmentDevice(
    world,
    alice,
    {
      body: { error: "temporary outage" },
      label: "alice-enroll-retry",
      maxOverrides: 1,
      status: 503,
    },
    async (transientPhone) => {
      expect((await laptop.sdk.devices.list()).length).toBe(2);
      transientPhone.sdk.network.setOnline(false);
      transientPhone.sdk.network.setOnline(true);
      await expectDeferredInstallEnrolls(
        laptop,
        transientPhone,
        3,
        "transiently failed enrollment to complete on network return",
      );
    },
  );

  // Case 2: initial PUT /auth/device-state gets a permanent 403 refusal.
  // A network return does not retry it (bounded timer silence is covered by
  // `tests_enrollment_retry.rs`).
  await withFailedEnrollmentDevice(
    world,
    alice,
    {
      body: { code: "forbidden", error: "permanent refusal" },
      label: "alice-enroll-refused",
      maxOverrides: Number.POSITIVE_INFINITY,
      status: 403,
    },
    async (refusedPhone, attempts) => {
      refusedPhone.sdk.network.setOnline(false);
      refusedPhone.sdk.network.setOnline(true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(attempts()).toBe(1);
      expect((await laptop.sdk.devices.list()).length).toBe(3);
    },
  );

  expectNoSecurityIncidents(world);
}, 240_000);

test("a blank install with the root key refuses silent login with device_unknown until explicitly added", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const blank = await world.openBlankDevice("alice-wiped");
  try {
    await blank.sdk.identity.setKeyPairs(alice.keys);
    const before = blank.transport.history.length;
    expect(await blank.sdk.session.login()).toBe(false);
    expect(blank.sdk.session.snapshot.signInRefusal).toBe("device_unknown");
    expect(blank.transport.history.slice(before)).toEqual([]);

    expect(await blank.addDeviceSignIn()).toBe(true);
    expect(blank.sdk.session.snapshot.signInRefusal).toBeNull();
    expect((await blank.sdk.devices.list()).length).toBe(2);
  } finally {
    blank.dispose();
  }
  expectNoSecurityIncidents(world);
}, 180_000);
