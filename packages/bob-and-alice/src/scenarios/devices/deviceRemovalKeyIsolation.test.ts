import { expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../../harness/groupKeyEpochs";
import { until } from "../../harness/until";
import {
  createTeamGroup,
  registerOrgMembers,
  useScenarioWorld,
} from "../scenarioSetup.testUtils";
import {
  base64ToBytes,
  enrollAdditionalDevice,
  expectDeviceReadsText,
  expectOnlySecretKeyUnwraps,
  fetchAuthedJson,
  fetchLatestContainerKek,
} from "./deviceScenario.testUtils";

keepPersistentDeviceBacking(
  "restarts enrolled devices and inspects heldSecrets via SQL",
);

const scenario = useScenarioWorld();

test("removed device loses access to newly rotated personal root, documents, and direct-user shares while existing shared writes keep working", async () => {
  const world = await scenario.create();
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);
  const aliceRoot = world.root(alice);

  // Set up an existing shared group folder before any device is removed.
  const sharedGroup = await createTeamGroup(world, alice, [bob]);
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
  const { device: aliceTablet } = await enrollAdditionalDevice(world, alice);
  const { device: alicePhone, deviceId: alicePhoneId } =
    await enrollAdditionalDevice(world, alice);
  const bobLaptop = await world.restartDevice(bob);
  const { device: bobPhone, deviceId: bobPhoneId } =
    await enrollAdditionalDevice(world, bob);
  const alicePhoneOldToken = alicePhone.sdk.session.authToken;

  const [aliceEpoch1SecretKey] =
    alicePhone.heldSecrets().userEncryptionSecretKeys;
  const [bobEpoch1SecretKey] = bobPhone.heldSecrets().userEncryptionSecretKeys;
  if (!aliceEpoch1SecretKey || !bobEpoch1SecretKey) {
    throw new Error("expected enrolled epoch-1 user encryption secret keys");
  }

  // 1. Bob removes his stolen phone. Even BEFORE Alice rotates the shared
  //    group, Bob's laptop and Alice's laptop MUST still read and write the
  //    existing shared folder. Her devices are offline, or they would rotate
  //    it at once; the other two stay so until she removes one herself.
  const aliceDevices = [aliceLaptop, aliceTablet, alicePhone];
  for (const device of aliceDevices) {
    await device.idle();
    device.setOnline(false);
  }
  await expect(bobLaptop.sdk.devices.remove(bobPhoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  const bobLaptopKeys = bobLaptop.heldSecrets().userEncryptionSecretKeys;
  expect(bobLaptopKeys).toHaveLength(2);

  await world.editDocument(
    bob,
    preRemovalDoc,
    "bob write after phone removal",
    bobLaptop,
  );
  aliceLaptop.setOnline(true);
  await expectDeviceReadsText(
    aliceLaptop,
    world,
    preRemovalDoc,
    "bob write after phone removal",
    "alice reads bob's write after bob removed a device",
  );
  await world.editDocument(
    alice,
    preRemovalDoc,
    "alice write after bob phone removal",
    aliceLaptop,
  );
  await expectDeviceReadsText(
    bobLaptop,
    world,
    preRemovalDoc,
    "alice write after bob phone removal",
    "bob reads alice's write after bob removed a device",
  );

  // Revoking the shared group's grant after Bob removed his phone rotates
  // the group key and MUST refresh Bob's cached device chain to epoch 2, unless
  // her laptop has read it already to give the group a new key.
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
  await expectDeviceReadsText(
    bobLaptop,
    world,
    postRemovalDirectDoc,
    "direct share at bob epoch 2",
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
  const bobRootKem = bob.keys.encapsulationKeyPair;
  if (!bobRootKem) throw new Error("expected bob root encapsulation key pair");
  await expectOnlySecretKeyUnwraps(bobDirectEntries, bobEpoch2SecretKey, [
    bobEpoch1SecretKey,
    bobRootKem.secretKey,
  ]);

  aliceTablet.setOnline(true);
  alicePhone.setOnline(true);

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
  const aliceLaptopKeys = aliceLaptop.heldSecrets().userEncryptionSecretKeys;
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
  await expectDeviceReadsText(
    aliceLaptop,
    world,
    postRemovalPersonalDoc,
    "personal secret after removal",
    "alice laptop reads personal document created after phone removal",
  );

  // Alice's surviving 3rd device (tablet) never signs in again after the
  // removal; it automatically refreshes its own device chain on unwrap miss
  // and reads the post-removal personal document mid-session.
  await expectDeviceReadsText(
    aliceTablet,
    world,
    postRemovalPersonalDoc,
    "personal secret after removal",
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
  const adminPolicy = (await fetchAuthedJson(
    aliceLaptop,
    `/principals/group/${aliceAdminGroupId}/policy`,
  )) as {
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
  const aliceRootKem = alice.keys.encapsulationKeyPair;
  if (!aliceRootKem)
    throw new Error("expected alice root encapsulation key pair");
  await expectOnlySecretKeyUnwraps(aliceAdminEntries, aliceEpoch2SecretKey, [
    aliceEpoch1SecretKey,
    aliceRootKem.secretKey,
  ]);

  // The removed phone's revoked session is rejected by the API, and restarting
  // fails sign-in without silently falling back to the root key (#3580).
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

  await expect(world.restartDevice(alice, alicePhone)).rejects.toThrow(
    "could not log in after restart",
  );
  alice.devices.splice(alice.devices.indexOf(alicePhone), 1);

  expectNoSecurityIncidents(world);
}, 300_000);

test("a surviving enrolled device with no local pending marker rotates stale personal-org groups when the removing device failed to rotate", async () => {
  const world = await scenario.create();
  const alice = await world.register("alice");
  const aliceLaptop = await world.restartDevice(alice);
  const { device: aliceTablet } = await enrollAdditionalDevice(world, alice);
  const { deviceId: alicePhoneId } = await enrollAdditionalDevice(world, alice);

  const groupIds = await loadBuiltinGroupIds(aliceLaptop);

  // Online, the tablet would hear of the new key and rotate before it restarts.
  await aliceTablet.idle();
  aliceTablet.setOnline(false);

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

  // Admins and Members still wrap to epoch 1 right after the failed rotation.
  const readKeyEpochs = (device: Device) =>
    Promise.all(
      groupIds.map((id) => readMemberKeyEpoch(device, id, alice.userId)),
    );
  expect(await readKeyEpochs(aliceTablet)).toEqual([1, 1]);

  // Alice's surviving tablet NEVER performed the removal and has NO local
  // pending_personal_org_rotations marker. Signing in recovers epoch 2 and
  // automatically detects and rotates the stale personal-org groups to epoch 2.
  const restartedTablet = await world.restartDevice(alice, aliceTablet);
  await until(
    async () =>
      (await readKeyEpochs(restartedTablet)).every((epoch) => epoch === 2),
    "surviving tablet with no local marker to auto-rotate stale personal-org Admins and Members groups to epoch 2",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
