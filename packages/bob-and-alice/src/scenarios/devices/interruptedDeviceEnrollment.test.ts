import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { registerSeedIdentity } from "../../harness/registration";
import type { ObservedRequest } from "../../harness/transport";
import { World } from "../../harness/world";

let world: World | null = null;
const extraDevices: Device[] = [];

afterEach(() => {
  for (const device of extraDevices.splice(0)) {
    device.dispose();
  }
  world?.dispose();
  world = null;
});

function expectNoExtraIncidents(): void {
  for (const device of extraDevices) {
    expect({ device: device.label, incidents: device.incidents }).toEqual({
      device: device.label,
      incidents: [],
    });
  }
}

function isDeviceStatePut({ method, path }: ObservedRequest): boolean {
  return method === "PUT" && path === "/auth/device-state";
}

async function readLocalEnrollment(device: Device, userId: string) {
  const res = await device.engine.dispatch({
    identityTrustDomain: device.apiOrigin,
    method: "getDeviceEnrollment",
    userId,
  });
  return res.kind === "deviceEnrollment" ? res.enrollment : null;
}

async function serverActiveDeviceIds(
  device: Device,
  userId: string,
): Promise<string[]> {
  const response = await fetch(
    `${device.transport.origin}/auth/device-states/${userId}?afterVersion=0`,
    { headers: { authorization: `Bearer ${device.sdk.session.authToken}` } },
  );
  if (response.status !== 200) throw new Error(`answered ${response.status}`);
  const body = (await response.json()) as {
    readonly links: ReadonlyArray<{
      readonly state: {
        readonly devices: ReadonlyArray<{ readonly deviceId: string }>;
      };
    }>;
  };
  return body.links.at(-1)?.state.devices.map(({ deviceId }) => deviceId) ?? [];
}

test("an interrupted device enrollment adopts its pre-committed keys after restart without creating a second device", async () => {
  const activeWorld = await World.create();
  world = activeWorld;
  const alice = await activeWorld.register("alice");
  const primary = alice.devices[0];
  if (!primary) throw new Error("alice has no primary device");
  expect(await serverActiveDeviceIds(primary, alice.userId)).toHaveLength(1);

  const laptop = await activeWorld.openBlankDevice("alice-laptop", undefined, {
    persistent: true,
  });
  extraDevices.push(laptop);
  await laptop.sdk.identity.setKeyPairs(alice.keys);

  const commitGate = laptop.transport.hold("after-response", isDeviceStatePut);
  const firstLogin = laptop.addDeviceSignIn().catch(() => false);
  const committed = await commitGate.wait({ during: firstLogin });
  expect(committed.status).toBe(200);
  expect(await serverActiveDeviceIds(primary, alice.userId)).toHaveLength(2);

  // Pending keys are already committed locally before the PUT answer arrives.
  const pendingBeforeDrop = await readLocalEnrollment(laptop, alice.userId);
  expect(pendingBeforeDrop?.status).toBe("pending");
  const pendingDeviceId = pendingBeforeDrop?.deviceId ?? "";
  expect(pendingDeviceId.length).toBeGreaterThan(0);

  commitGate.drop();
  await firstLogin;

  // Reopen over the same encrypted SQLite database and sign in again.
  const reopened = await laptop.reload();
  extraDevices.push(reopened);
  await reopened.sdk.identity.setKeyPairs(alice.keys);
  const historyBefore = reopened.transport.history.length;
  expect(await reopened.sdk.session.login()).toBe(true);

  const putsOnRetry = reopened.transport.history
    .slice(historyBefore)
    .filter(isDeviceStatePut);
  expect(putsOnRetry).toHaveLength(0);
  expect(await serverActiveDeviceIds(primary, alice.userId)).toHaveLength(2);
  const enrolled = await readLocalEnrollment(reopened, alice.userId);
  expect(enrolled?.status).toBe("enrolled");
  expect(enrolled?.deviceId).toBe(pendingDeviceId);
  expectNoSecurityIncidents(activeWorld);
  expectNoExtraIncidents();
}, 180_000);

async function openRegisteredSeedAccount(label: string, seedByte: number) {
  const activeWorld = await World.create();
  world = activeWorld;
  const first = await activeWorld.openBlankDevice(label);
  extraDevices.push(first);
  const seedPhrase = await registerSeedIdentity(first.sdk, seedByte);
  const userId = first.sdk.session.userId;
  if (!userId) throw new Error("expected registered seed userId");
  expect(await serverActiveDeviceIds(first, userId)).toHaveLength(1);
  return { activeWorld, first, seedPhrase, userId };
}

test("an interrupted seed-phrase recovery adopts its pre-committed keys and a clear 403 refusal erases them", async () => {
  const { activeWorld, first, seedPhrase, userId } =
    await openRegisteredSeedAccount("seed-primary", 0x57);

  // 1) Server commits PUT /auth/device-state, response drops -> restart adopts
  //    the pre-committed device keys without enrolling a second device.
  const recovered = await activeWorld.openBlankDevice(
    "seed-recovered",
    undefined,
    { persistent: true },
  );
  extraDevices.push(recovered);
  const commitGate = recovered.transport.hold(
    "after-response",
    isDeviceStatePut,
  );
  const firstRecover = recovered.sdk.devices
    .recoverWithSeedPhrase(seedPhrase, { label: "Recovered Laptop" })
    .catch(() => null);
  const committed = await commitGate.wait({ during: firstRecover });
  expect(committed.status).toBe(200);
  expect(await serverActiveDeviceIds(first, userId)).toHaveLength(2);

  const pendingBeforeDrop = await readLocalEnrollment(recovered, userId);
  expect(pendingBeforeDrop?.status).toBe("pending");
  const pendingDeviceId = pendingBeforeDrop?.deviceId ?? "";
  expect(pendingDeviceId.length).toBeGreaterThan(0);

  commitGate.drop();
  await firstRecover;

  const reopened = await recovered.reload();
  extraDevices.push(reopened);
  const historyBefore = reopened.transport.history.length;
  const outcome = await reopened.sdk.devices.recoverWithSeedPhrase(seedPhrase, {
    label: "Recovered Laptop",
  });
  expect(outcome).toMatchObject({
    deviceId: pendingDeviceId,
    status: "recovered",
  });
  const putsOnRetry = reopened.transport.history
    .slice(historyBefore)
    .filter(isDeviceStatePut);
  expect(putsOnRetry).toHaveLength(0);
  expect(await serverActiveDeviceIds(first, userId)).toHaveLength(2);
  const enrolled = await readLocalEnrollment(reopened, userId);
  expect(enrolled?.status).toBe("enrolled");
  expect(enrolled?.deviceId).toBe(pendingDeviceId);

  // 2) Clear 403 refusal on PUT /auth/device-state erases pre-committed pending keys.
  const refused = await activeWorld.openBlankDevice("seed-refused");
  extraDevices.push(refused);
  refused.transport.overrideResponses(
    isDeviceStatePut,
    () =>
      new Response(JSON.stringify({ error: "forbidden" }), {
        headers: { "content-type": "application/json" },
        status: 403,
      }),
  );
  await expect(
    refused.sdk.devices.recoverWithSeedPhrase(seedPhrase, { label: "Refused" }),
  ).rejects.toThrow();
  expect(await readLocalEnrollment(refused, userId)).toBeNull();
  expectNoSecurityIncidents(activeWorld);
  expectNoExtraIncidents();
}, 180_000);

test("root-key enrollment and seed-phrase recovery refuse an empty device chain from a dishonest server", async () => {
  const { activeWorld, first, seedPhrase, userId } =
    await openRegisteredSeedAccount("empty-chain-primary", 0x58);
  const isDeviceStatesRead = (req: {
    readonly method: string;
    readonly path: string;
  }) => req.method === "GET" && req.path === `/auth/device-states/${userId}`;
  const openWithEmptyChain = async (label: string) => {
    const device = await activeWorld.openBlankDevice(label);
    extraDevices.push(device);
    device.transport.overrideResponses(
      isDeviceStatesRead,
      () =>
        new Response(JSON.stringify({ head: null, links: [] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    );
    return device;
  };

  // 1) Root-key sign-in refuses an empty chain without authoring a second v1
  //    or arming deferred enrollment retries.
  const rootInstall = await openWithEmptyChain("empty-chain-root");
  await rootInstall.sdk.identity.importSeedPhrase(seedPhrase);
  expect(await rootInstall.addDeviceSignIn()).toBe(true);
  expect(rootInstall.transport.history.filter(isDeviceStatePut)).toHaveLength(
    0,
  );
  expect(await readLocalEnrollment(rootInstall, userId)).toBeNull();

  // A network reconnect triggers deferred enrollment immediately when armed;
  // bounded backoff silence is covered by `tests_enrollment_retry.rs`.
  const readsBeforeReconnect =
    rootInstall.transport.history.filter(isDeviceStatesRead).length;
  rootInstall.sdk.network.setOnline(false);
  rootInstall.sdk.network.setOnline(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(rootInstall.transport.history.filter(isDeviceStatePut)).toHaveLength(
    0,
  );
  expect(rootInstall.transport.history.filter(isDeviceStatesRead).length).toBe(
    readsBeforeReconnect,
  );

  // 2) Seed-phrase recovery refuses an empty chain with a plain-English error
  //    and writes neither a remote state nor a local enrollment row.
  const recoveryInstall = await openWithEmptyChain("empty-chain-recovery");
  await expect(
    recoveryInstall.sdk.devices.recoverWithSeedPhrase(seedPhrase, {
      label: "Recovered",
    }),
  ).rejects.toThrow(
    "The server returned no device history for this account; refusing to start a new one.",
  );
  expect(
    recoveryInstall.transport.history.filter(isDeviceStatePut),
  ).toHaveLength(0);
  expect(await readLocalEnrollment(recoveryInstall, userId)).toBeNull();
  expect(recoveryInstall.sdk.session.isAuthenticated).toBe(false);
  expect(await serverActiveDeviceIds(first, userId)).toHaveLength(1);
  expectNoSecurityIncidents(activeWorld);
  expectNoExtraIncidents();
}, 180_000);
