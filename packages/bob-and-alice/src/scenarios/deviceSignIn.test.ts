import { afterEach, expect, test } from "bun:test";
import { unwrapDek } from "@tearleads/crypto";

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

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

  // The phone's device key no longer signs in. It still holds the recovery
  // phrase, so it signs in with the root key, finds its removal, and is not
  // a device of the chain again.
  const signedInAgain = await world.restartDevice(alice, phone);
  expect((await currentSession(signedInAgain)).deviceId).toBeNull();
  expect(await signedInAgain.sdk.devices.list()).toMatchObject([
    { deviceId: laptopId, isThisInstall: false },
  ]);
  expectNoSecurityIncidents(world);
}, 300_000);

test("removed device loses access to newly rotated personal root and direct-user shares while existing shared writes keep working", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const aliceRoot = world.root(alice);
  await world.addToOrganization(alice, bob);

  // Set up an existing shared group folder before any device is removed.
  const sharedGroup = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, sharedGroup, bob);
  const preRemovalSharedFolder = await world.createFolder(
    alice,
    aliceRoot,
    "PreRemovalShared",
  );
  const preRemovalDoc = await world.createDocument(
    alice,
    preRemovalSharedFolder,
    "before removal",
  );
  await world.shareWithGroup(
    alice,
    preRemovalSharedFolder,
    sharedGroup,
    "write",
  );
  await expectAccess(world, preRemovalDoc);

  // Both Alice and Bob enroll a second device (phone), and we snapshot each
  // phone's pre-removal epoch-1 encryption secret key as a compromised device
  // that refuses to erase its keys.
  const aliceLaptop = await world.restartDevice(alice);
  const alicePhone = await world.restartDevice(
    alice,
    await world.newDevice(alice),
  );
  const bobLaptop = await world.restartDevice(bob);
  const bobPhone = await world.restartDevice(bob, await world.newDevice(bob));

  const alicePhoneId = (await currentSession(alicePhone)).deviceId;
  const bobPhoneId = (await currentSession(bobPhone)).deviceId;
  if (!alicePhoneId || !bobPhoneId) throw new Error("expected phone devices");

  const [aliceEpoch1SecretKey] =
    alicePhone.sdk.runtime.input().crypto.userEncryptionSecretKeys ?? [];
  const [bobEpoch1SecretKey] =
    bobPhone.sdk.runtime.input().crypto.userEncryptionSecretKeys ?? [];
  if (!aliceEpoch1SecretKey || !bobEpoch1SecretKey) {
    throw new Error("expected enrolled epoch-1 user encryption secret keys");
  }

  // 1. Bob removes his stolen phone. Even BEFORE Alice rotates the shared
  //    group, Bob's laptop and Alice's laptop MUST still read and write the
  //    existing shared folder.
  await expect(bobLaptop.sdk.devices.remove(bobPhoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  const bobLaptopKeys =
    bobLaptop.sdk.runtime.input().crypto.userEncryptionSecretKeys ?? [];
  expect(bobLaptopKeys).toHaveLength(2);

  await world.editDocument(
    bob,
    preRemovalDoc,
    "bob write after phone removal",
    bobLaptop,
  );
  await until(
    async () =>
      (await readText(
        aliceLaptop,
        world?.documentRef(preRemovalDoc) ?? never(),
      )) === "bob write after phone removal",
    "alice reads bob's write after bob removed a device",
  );
  await world.editDocument(
    alice,
    preRemovalDoc,
    "alice write after bob phone removal",
    aliceLaptop,
  );
  await until(
    async () =>
      (await readText(
        bobLaptop,
        world?.documentRef(preRemovalDoc) ?? never(),
      )) === "alice write after bob phone removal",
    "bob reads alice's write after bob removed a device",
  );

  // 2. Alice shares a brand-new folder directly with Bob AFTER Bob removed his
  //    phone. The direct-user wrap targets Bob's epoch 2, so Bob's laptop reads
  //    it while Bob's stolen phone's epoch-1 key and Bob's root key cannot.
  const postRemovalDirectFolder = await world.createFolder(
    alice,
    aliceRoot,
    "PostRemovalDirect",
  );
  const postRemovalDirectDoc = await world.createDocument(
    alice,
    postRemovalDirectFolder,
    "direct share at bob epoch 2",
  );
  await world.shareWithUser(alice, postRemovalDirectFolder, bob);
  await until(
    async () =>
      (await readText(
        bobLaptop,
        world?.documentRef(postRemovalDirectDoc) ?? never(),
      )) === "direct share at bob epoch 2",
    "bob laptop reads direct share wrapped to epoch 2",
  );

  const bobDirectProjectionRes = await fetch(
    `${bobLaptop.apiOrigin}/containers/writer-projections/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobLaptop.sdk.session.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ containerIds: [postRemovalDirectFolder.id] }),
    },
  );
  expect(bobDirectProjectionRes.status).toBe(200);
  const bobDirectProjectionBody = (await bobDirectProjectionRes.json()) as {
    results: Array<{
      containerId: string;
      projection?: {
        containerKeks: Array<{
          wraps: Array<{
            recipientKind: string;
            recipientId: string;
            recipientKeyFingerprint: string;
            kemCipherText: string;
            wrappedKey: string;
          }>;
        }>;
      };
    }>;
  };
  const bobDirectWraps =
    bobDirectProjectionBody.results[0]?.projection?.containerKeks
      .at(-1)
      ?.wraps.filter(
        (wrap) =>
          wrap.recipientKind === "user" && wrap.recipientId === bob.userId,
      ) ?? [];
  expect(bobDirectWraps.length).toBe(1);
  const bobDirectEntries = bobDirectWraps.map((wrap) => ({
    keyFingerprint: wrap.recipientKeyFingerprint,
    kemCipherText: base64ToBytes(wrap.kemCipherText),
    wrappedKey: base64ToBytes(wrap.wrappedKey),
  }));

  const bobEpoch2SecretKey = bobLaptopKeys[0];
  if (!bobEpoch2SecretKey) throw new Error("expected bob epoch-2 key");
  await expect(
    unwrapDek(bobDirectEntries, bobEpoch2SecretKey),
  ).resolves.toBeInstanceOf(Uint8Array);
  await expect(
    unwrapDek(bobDirectEntries, bobEpoch1SecretKey),
  ).rejects.toThrow();
  const bobRootKem = bob.keys.encapsulationKeyPair;
  if (!bobRootKem) throw new Error("expected bob root encapsulation key pair");
  await expect(
    unwrapDek(bobDirectEntries, bobRootKem.secretKey),
  ).rejects.toThrow();

  // 3. Alice removes her own phone. Removing it rotates Alice's personal org
  //    Admins group + personal root container to epoch 2, so Alice's stolen
  //    phone's epoch-1 key and Alice's root key cannot unwrap the rotated
  //    Admins group key (which guards the personal root and any new personal
  //    folders).
  await expect(aliceLaptop.sdk.devices.remove(alicePhoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  const aliceLaptopKeys =
    aliceLaptop.sdk.runtime.input().crypto.userEncryptionSecretKeys ?? [];
  expect(aliceLaptopKeys).toHaveLength(2);

  const postRemovalPersonalFolder = await world.createFolder(
    alice,
    aliceRoot,
    "PostRemovalPersonal",
  );
  const postRemovalPersonalDoc = await world.createDocument(
    alice,
    postRemovalPersonalFolder,
    "personal secret after removal",
  );
  await until(
    async () =>
      (await readText(
        aliceLaptop,
        world?.documentRef(postRemovalPersonalDoc) ?? never(),
      )) === "personal secret after removal",
    "alice laptop reads personal document created after phone removal",
  );

  const alicePersonalOrgId = aliceLaptop.sdk.session.defaultOrganizationId;
  if (!alicePersonalOrgId) throw new Error("expected alice personal org");
  const aliceDirectory =
    await aliceLaptop.sdk.organizations.loadDirectoryAndGroups();
  const aliceAdminGroupId = aliceDirectory?.groups.find(
    (group) =>
      group.isBuiltin && group.groupId !== aliceDirectory.memberGroupId,
  )?.groupId;
  if (!aliceAdminGroupId) throw new Error("expected alice admin group");
  const adminPolicyRes = await fetch(
    `${aliceLaptop.apiOrigin}/principals/group/${aliceAdminGroupId}/policy`,
    {
      headers: {
        authorization: `Bearer ${aliceLaptop.sdk.session.authToken}`,
      },
    },
  );
  expect(adminPolicyRes.status).toBe(200);
  const adminPolicy = (await adminPolicyRes.json()) as {
    currentState: { keyEpoch: number };
    currentMemberEnvelopes: {
      envelopes: Array<{
        userId: string;
        userKeyEpoch: number;
        memberKeyFingerprint: string;
        kemCipherText: string;
        wrappedKey: string;
      }>;
    };
  };
  expect(adminPolicy.currentState.keyEpoch).toBeGreaterThanOrEqual(2);
  const aliceAdminEnvelopes =
    adminPolicy.currentMemberEnvelopes.envelopes.filter(
      (env) => env.userId === alice.userId,
    );
  expect(aliceAdminEnvelopes).toHaveLength(1);
  expect(aliceAdminEnvelopes[0]?.userKeyEpoch).toBe(2);
  const aliceAdminEntries = aliceAdminEnvelopes.map((env) => ({
    keyFingerprint: env.memberKeyFingerprint,
    kemCipherText: base64ToBytes(env.kemCipherText),
    wrappedKey: base64ToBytes(env.wrappedKey),
  }));

  const aliceEpoch2SecretKey = aliceLaptopKeys[0];
  if (!aliceEpoch2SecretKey) throw new Error("expected alice epoch-2 key");
  await expect(
    unwrapDek(aliceAdminEntries, aliceEpoch2SecretKey),
  ).resolves.toBeInstanceOf(Uint8Array);
  await expect(
    unwrapDek(aliceAdminEntries, aliceEpoch1SecretKey),
  ).rejects.toThrow();
  const aliceRootKem = alice.keys.encapsulationKeyPair;
  if (!aliceRootKem)
    throw new Error("expected alice root encapsulation key pair");
  await expect(
    unwrapDek(aliceAdminEntries, aliceRootKem.secretKey),
  ).rejects.toThrow();

  expectNoSecurityIncidents(world);
}, 300_000);
