import { afterEach, expect, test } from "bun:test";
import { unwrapDek } from "@tearleads/crypto";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { until } from "../harness/until";
import { World } from "../harness/world";

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

interface ContainerProjectionKek {
  readonly keyEpoch: {
    readonly id: string;
    readonly keyEpoch: number;
  };
  readonly wraps: ReadonlyArray<{
    readonly recipientKind: string;
    readonly recipientId: string;
    readonly recipientKeyEpochId: string;
    readonly recipientKeyFingerprint: string;
    readonly kemCipherText: string;
    readonly wrappedKey: string;
  }>;
}

async function fetchLatestContainerKek(
  device: Device,
  containerId: string,
): Promise<ContainerProjectionKek> {
  const res = await fetch(
    `${device.apiOrigin}/containers/writer-projections/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${device.sdk.session.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ containerIds: [containerId] }),
    },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    results: Array<{
      projection?: {
        containerKeks: ContainerProjectionKek[];
      };
    }>;
  };
  const latest = body.results[0]?.projection?.containerKeks.at(-1);
  if (!latest) throw new Error(`missing container KEK for ${containerId}`);
  return latest;
}

async function currentSession(device: Device) {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  if (!current) throw new Error("the device has no current session");
  return current;
}

function never(): never {
  throw new Error("world was cleared mid-test");
}

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

test("removed device loses access to newly rotated personal root, documents, and direct-user shares while existing shared writes keep working", async () => {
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

  // Alice enrolls a laptop, a surviving tablet (3rd device), and a phone;
  // Bob enrolls a laptop and a phone. We snapshot each phone's pre-removal
  // epoch-1 encryption secret key as a compromised device that refuses to
  // erase its keys.
  const aliceLaptop = await world.restartDevice(alice);
  const aliceTablet = await world.restartDevice(
    alice,
    await world.newDevice(alice),
  );
  const alicePhone = await world.restartDevice(
    alice,
    await world.newDevice(alice),
  );
  const bobLaptop = await world.restartDevice(bob);
  const bobPhone = await world.restartDevice(bob, await world.newDevice(bob));

  const alicePhoneId = (await currentSession(alicePhone)).deviceId;
  const bobPhoneId = (await currentSession(bobPhone)).deviceId;
  if (!alicePhoneId || !bobPhoneId) throw new Error("expected phone devices");
  const alicePhoneOldToken = alicePhone.sdk.session.authToken;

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

  // Revoking the shared group's grant after Bob removed his phone rotates
  // the group key and MUST refresh Bob's cached device chain to epoch 2.
  await world.revoke(alice, preRemovalSharedFolder, sharedGroup, aliceLaptop);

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

  const bobDirectKek = await fetchLatestContainerKek(
    bobLaptop,
    postRemovalDirectFolder.id,
  );
  const bobDirectWraps = bobDirectKek.wraps.filter(
    (wrap) => wrap.recipientKind === "user" && wrap.recipientId === bob.userId,
  );
  expect(bobDirectWraps).toHaveLength(1);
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

  // 3. Alice removes her own phone. Snapshot her personal root KEK before
  //    removal, then verify removal rotates Admins + personal root so her
  //    stolen phone cannot unwrap the rotated root, new folder, or new doc.
  const preRemovalRootKek = await fetchLatestContainerKek(
    aliceLaptop,
    aliceRoot.id,
  );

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

  // Alice's surviving 3rd device (tablet) never signs in again after the
  // removal; it automatically refreshes its own device chain on unwrap miss
  // and reads the post-removal personal document mid-session.
  await until(
    async () =>
      (await readText(
        aliceTablet,
        world?.documentRef(postRemovalPersonalDoc) ?? never(),
      )) === "personal secret after removal",
    "alice surviving tablet recovers epoch 2 mid-session and reads personal doc",
  );

  // Personal root KEK advanced past the pre-removal epoch, and the new
  // personal folder wraps ONLY to that rotated root KEK (never the old one).
  const postRemovalRootKek = await fetchLatestContainerKek(
    aliceLaptop,
    aliceRoot.id,
  );
  expect(postRemovalRootKek.keyEpoch.keyEpoch).toBeGreaterThan(
    preRemovalRootKek.keyEpoch.keyEpoch,
  );
  expect(postRemovalRootKek.keyEpoch.id).not.toBe(
    preRemovalRootKek.keyEpoch.id,
  );

  const postRemovalFolderKek = await fetchLatestContainerKek(
    aliceLaptop,
    postRemovalPersonalFolder.id,
  );
  expect(postRemovalFolderKek.wraps).toHaveLength(1);
  expect(postRemovalFolderKek.wraps[0]?.recipientKind).toBe("container");
  expect(postRemovalFolderKek.wraps[0]?.recipientKeyEpochId).toBe(
    postRemovalRootKek.keyEpoch.id,
  );

  // Admins group rotated to userKeyEpoch 2; Alice's stolen phone epoch-1 key
  // and Alice's root key cannot unwrap it.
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

  // The removed phone's revoked session is rejected by the API, and even if
  // restarted (signing in with the Stage-1 root fallback, finding its removal,
  // and dropping user encryption keys) it cannot decrypt the post-removal doc.
  const revokedSessionRes = await fetch(
    `${alicePhone.apiOrigin}/containers/writer-projections/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${alicePhoneOldToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ containerIds: [postRemovalPersonalFolder.id] }),
    },
  );
  expect(revokedSessionRes.status).toBe(401);

  const restartedAlicePhone = await world.restartDevice(alice, alicePhone);
  expect(
    restartedAlicePhone.sdk.runtime.input().crypto.userEncryptionSecretKeys ??
      [],
  ).toEqual([]);
  const phoneRead = await readText(
    restartedAlicePhone,
    world.documentRef(postRemovalPersonalDoc),
  );
  // Even if the removed phone sees the document metadata under Stage 1's
  // temporary root-key sign-in fallback, it cannot unwrap the rotated
  // personal root / folder / document keys, so no plaintext is decrypted.
  expect(phoneRead === null || phoneRead === "").toBe(true);

  expectNoSecurityIncidents(world);
}, 300_000);

test("a surviving enrolled device with no local pending marker rotates stale personal-org groups when the removing device failed to rotate", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const aliceLaptop = await world.restartDevice(alice);
  const aliceTablet = await world.restartDevice(
    alice,
    await world.newDevice(alice),
  );
  const alicePhone = await world.restartDevice(
    alice,
    await world.newDevice(alice),
  );
  const alicePhoneId = (await currentSession(alicePhone)).deviceId;
  if (!alicePhoneId) throw new Error("expected alice phone device");

  const aliceDirectory =
    await aliceLaptop.sdk.organizations.loadDirectoryAndGroups();
  const aliceAdminGroupId = aliceDirectory?.groups.find(
    (group) =>
      group.isBuiltin && group.groupId !== aliceDirectory.memberGroupId,
  )?.groupId;
  if (!aliceAdminGroupId) throw new Error("expected alice admin group");

  // Simulate the removing device committing the device removal (advancing
  // userKeyEpoch 1 -> 2) while failing its immediate personal-org rotation
  // (e.g. losing connectivity immediately after PUT /auth/device-state).
  aliceLaptop.transport.overrideResponses(
    (req) => req.method === "POST" || req.path.includes("/principals/"),
    () => new Response("offline", { status: 503 }),
  );
  const removeOutcome = await aliceLaptop.sdk.devices.remove(alicePhoneId);
  expect(removeOutcome).toEqual({
    personalOrgRotated: false,
    status: "removed",
    thisInstall: false,
  });

  // Confirm Admins still wraps to epoch 1 right after the failed rotation.
  const readGroupEnvelopeEpoch = async (
    device: Device,
    groupId: string,
  ): Promise<number | null> => {
    const res = await fetch(
      `${device.apiOrigin}/principals/group/${groupId}/policy`,
      {
        headers: {
          authorization: `Bearer ${device.sdk.session.authToken}`,
        },
      },
    );
    if (res.status === 202) return null;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      currentMemberEnvelopes: {
        envelopes: Array<{ userId: string; userKeyEpoch: number }>;
      };
    };
    const self = body.currentMemberEnvelopes.envelopes.find(
      (env) => env.userId === alice.userId,
    );
    if (!self) throw new Error(`expected self envelope in group ${groupId}`);
    return self.userKeyEpoch;
  };
  const aliceMemberGroupId = aliceDirectory?.memberGroupId;
  if (!aliceMemberGroupId) throw new Error("expected alice member group");
  expect(await readGroupEnvelopeEpoch(aliceTablet, aliceAdminGroupId)).toBe(1);
  expect(await readGroupEnvelopeEpoch(aliceTablet, aliceMemberGroupId)).toBe(1);

  // Alice's surviving tablet NEVER performed the removal and has NO local
  // pending_personal_org_rotations marker. Signing in recovers epoch 2 and
  // automatically detects and rotates the stale personal-org groups to epoch 2.
  const restartedTablet = await world.restartDevice(alice, aliceTablet);
  await until(
    async () =>
      (await readGroupEnvelopeEpoch(restartedTablet, aliceAdminGroupId)) ===
        2 &&
      (await readGroupEnvelopeEpoch(restartedTablet, aliceMemberGroupId)) === 2,
    "surviving tablet with no local marker to auto-rotate stale personal-org Admins and Members groups to epoch 2",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
