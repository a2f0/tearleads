import { afterEach, expect, test } from "bun:test";
import { unwrapDek } from "@tearleads/crypto";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { letADayPassSinceKeyLooks } from "../../harness/sharedRotationRuns";
import { startTrial } from "../../harness/startTrial";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

keepPersistentDeviceBacking(
  "restarts enrolled devices and inspects heldSecrets via SQL",
);

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

let world: World | null = null;

afterEach(() => {
  world?.dispose();
  world = null;
});

async function currentDeviceId(device: Device): Promise<string | null> {
  const sessions = await device.sdk.session.listSessions();
  return sessions.find((session) => session.isCurrent)?.deviceId ?? null;
}

interface ServerPrincipalPolicy {
  readonly currentState: {
    readonly keyEpoch: number;
    readonly version: number;
  };
  readonly currentMemberEnvelopes: {
    readonly envelopes: ReadonlyArray<{
      readonly kemCipherText: string;
      readonly memberKeyFingerprint: string;
      readonly userId: string;
      readonly userKeyEpoch: number;
      readonly wrappedKey: string;
    }>;
  };
}

async function fetchGroupPolicyOrPending(
  device: Device,
  groupId: string,
): Promise<ServerPrincipalPolicy | null> {
  const res = await fetch(
    `${device.apiOrigin}/principals/group/${groupId}/policy`,
    {
      headers: { authorization: `Bearer ${device.sdk.session.authToken}` },
    },
  );
  if (res.status === 202) return null;
  expect(res.status).toBe(200);
  return (await res.json()) as ServerPrincipalPolicy;
}

async function fetchGroupPolicy(
  device: Device,
  groupId: string,
): Promise<ServerPrincipalPolicy> {
  const policy = await fetchGroupPolicyOrPending(device, groupId);
  if (!policy)
    throw new Error(`Group ${groupId} policy is still pending (202)`);
  return policy;
}

async function fetchLatestContainerKekEpoch(
  device: Device,
  containerId: string,
): Promise<number> {
  const res = await fetch(
    `${device.apiOrigin}/containers/writer-projections/query`,
    {
      body: JSON.stringify({ containerIds: [containerId] }),
      headers: {
        authorization: `Bearer ${device.sdk.session.authToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    results: Array<{
      projection?: {
        containerKeks: Array<{ keyEpoch: { keyEpoch: number } }>;
      };
    }>;
  };
  const latest = body.results[0]?.projection?.containerKeks.at(-1);
  if (!latest) throw new Error(`missing container KEK for ${containerId}`);
  return latest.keyEpoch.keyEpoch;
}

test("member continues reading/writing after device removal before admin rotation, then admin auto-rotates shared groups without prompt", async () => {
  const activeWorld = await World.create({ fastKeyRotation: true });
  world = activeWorld;

  // 1. Alice (admin) and Bob (member with laptop + phone) join a shared org.
  const alice = await activeWorld.register("alice");
  const bob = await activeWorld.register("bob");
  const aliceDevice = await activeWorld.restartDevice(alice);
  const alicePersonalOrgId =
    aliceDevice.sdk.runtime.input().auth.defaultOrganizationId;
  if (!alicePersonalOrgId) {
    throw new Error("expected alice personal defaultOrganizationId");
  }
  const bobLaptop = await activeWorld.restartDevice(bob);
  const bobTablet = await activeWorld.restartDevice(
    bob,
    await activeWorld.newDevice(bob),
  );
  const bobPhone = await activeWorld.restartDevice(
    bob,
    await activeWorld.newDevice(bob),
  );

  const bobPhoneId = await currentDeviceId(bobPhone);
  if (!bobPhoneId) throw new Error("expected bobPhone deviceId");
  const bobEpoch1SecretKey = bobPhone
    .heldSecrets()
    .userEncryptionSecretKeys.at(-1);
  if (!bobEpoch1SecretKey) throw new Error("expected bob epoch-1 secret key");

  const sharedOrg = await aliceDevice.sdk.session.createOrganization({
    organizationProfileName: "Shared Team",
  });
  if (!sharedOrg) throw new Error("expected shared org creation");
  aliceDevice.enterOrganization(sharedOrg.organizationId);
  await startTrial(aliceDevice);
  await aliceDevice.idle();

  const editors = await aliceDevice.sdk.organizations.createGroup("Editors");
  const bobLink = await bobLaptop.sdk.userIdentities.createLink(
    "https://app.example.test",
  );
  await aliceDevice.sdk.userIdentities.verifyLink(bobLink);
  const directory =
    editors.directoryAndGroups ??
    (await aliceDevice.sdk.organizations.loadDirectoryAndGroups());
  if (!directory?.memberGroupId) throw new Error("expected memberGroupId");

  await aliceDevice.sdk.organizations.addUserToGroup({
    expectedGroupName: "Members",
    groupId: directory.memberGroupId,
    targetUserId: bob.userId,
  });
  await aliceDevice.sdk.organizations.addUserToGroup({
    expectedGroupName: "Editors",
    groupId: editors.groupId,
    targetUserId: bob.userId,
  });

  const aliceTree = await aliceDevice.tree();
  const sharedFolder = await aliceTree.createChild(
    sharedOrg.containerId,
    "Shared Folder",
  );
  if (!sharedFolder) throw new Error("expected shared folder");
  await aliceDevice.idle();
  expect(
    await aliceTree.shareWithGroup(sharedFolder.id, editors.groupId, "write", {
      expectedGroupName: "Editors",
    }),
  ).toBe(true);
  await aliceDevice.idle();

  const initialDocStore = aliceDevice.sdk.documents.open({
    containerId: sharedFolder.id,
    localId: crypto.randomUUID(),
  });
  await initialDocStore.setText("initial shared doc");
  await aliceDevice.idle();
  const documentId = initialDocStore.getSnapshot().documentId;
  if (!documentId) throw new Error("expected shared doc id");
  const docRef = { containerIds: [sharedFolder.id], documentId };
  const folderKekEpochBefore = await fetchLatestContainerKekEpoch(
    aliceDevice,
    sharedFolder.id,
  );

  // Both of Bob's devices initially read the shared doc under Editors epoch 1.
  await until(
    async () => (await readText(bobLaptop, docRef)) === "initial shared doc",
    "bobLaptop reads initial shared doc",
  );
  await until(
    async () => (await readText(bobPhone, docRef)) === "initial shared doc",
    "bobPhone reads initial shared doc",
  );

  // Confirm Editors currently wraps Bob at userKeyEpoch 1 AND Bob's stolen
  // phone's epoch-1 secret key DOES unwrap it before rotation (so the later
  // unwrap-failure assertion cannot pass for the wrong reason).
  const beforePolicy = await fetchGroupPolicy(aliceDevice, editors.groupId);
  const bobEnvelopeBefore = beforePolicy.currentMemberEnvelopes.envelopes.find(
    (env) => env.userId === bob.userId,
  );
  expect(bobEnvelopeBefore?.userKeyEpoch).toBe(1);
  if (!bobEnvelopeBefore) throw new Error("expected bob pre-rotation envelope");
  await expect(
    unwrapDek(
      [
        {
          kemCipherText: base64ToBytes(bobEnvelopeBefore.kemCipherText),
          keyFingerprint: bobEnvelopeBefore.memberKeyFingerprint,
          wrappedKey: base64ToBytes(bobEnvelopeBefore.wrappedKey),
        },
      ],
      bobEpoch1SecretKey,
    ),
  ).resolves.toBeInstanceOf(Uint8Array);

  // 2. Alice goes offline while Bob removes his stolen phone (userKeyEpoch 1 -> 2).
  aliceDevice.setOnline(false);
  await expect(bobLaptop.sdk.devices.remove(bobPhoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  await bobLaptop.idle();

  // 3. PROMISED INVARIANT: BEFORE Alice comes online / rotates the shared
  //    group, Bob's surviving laptop MUST still read AND write the shared doc
  //    using the existing group key / container KEK — AND the write reaches the
  //    server and is read by Bob's other surviving device (bobTablet) BEFORE
  //    Alice ever comes back online!
  expect(await readText(bobLaptop, docRef)).toBe("initial shared doc");
  const bobDocBeforeRotation = await readDocument(bobLaptop, docRef);
  if (!bobDocBeforeRotation) {
    throw new Error("expected bobLaptop document store before rotation");
  }
  await bobDocBeforeRotation.setText("bob wrote before admin rotation");
  await bobLaptop.idle();
  await until(
    async () =>
      (await readText(bobTablet, docRef)) === "bob wrote before admin rotation",
    "bobTablet reads bobLaptop's server-accepted pre-rotation edit while Alice is still offline",
  );

  // 4. Alice switches back to her personal org and comes back online a day
  //    later. She does not open the shared org at all. Her client looks at the
  //    members' keys, sees that Bob has a newer one (epoch 1 < 2), and rotates
  //    Members and Editors without any user prompt.
  aliceDevice.enterOrganization(alicePersonalOrgId);
  letADayPassSinceKeyLooks(aliceDevice);
  aliceDevice.setOnline(true);

  await until(
    async () => {
      const policy = await fetchGroupPolicyOrPending(
        aliceDevice,
        editors.groupId,
      );
      const bobEnv = policy?.currentMemberEnvelopes.envelopes.find(
        (env) => env.userId === bob.userId,
      );
      return bobEnv?.userKeyEpoch === 2;
    },
    "alice automatically rotates Editors to Bob's userKeyEpoch 2",
    60_000,
  );

  await until(async () => {
    const policy = await fetchGroupPolicyOrPending(
      aliceDevice,
      directory.memberGroupId,
    );
    const bobEnv = policy?.currentMemberEnvelopes.envelopes.find(
      (env) => env.userId === bob.userId,
    );
    return bobEnv?.userKeyEpoch === 2;
  }, "alice automatically rotates Members to Bob's userKeyEpoch 2");

  // 5. After automatic rotation:
  //    - The shared folder's container KEK was atomically rematerialized!
  //    - Bob's stolen phone's epoch-1 secret key CANNOT unwrap rotated Editors!
  //    - Bob's surviving laptop's epoch-2 secret key CAN unwrap rotated Editors!
  //    - Bob's stolen phone cannot sign back in after restart!
  const folderKekEpochAfter = await fetchLatestContainerKekEpoch(
    aliceDevice,
    sharedFolder.id,
  );
  expect(folderKekEpochAfter).toBeGreaterThan(folderKekEpochBefore);
  const rotatedEditors = await fetchGroupPolicy(aliceDevice, editors.groupId);
  expect(rotatedEditors.currentState.keyEpoch).toBeGreaterThan(
    beforePolicy.currentState.keyEpoch,
  );
  const bobRotatedEntries = rotatedEditors.currentMemberEnvelopes.envelopes
    .filter((env) => env.userId === bob.userId)
    .map((env) => ({
      keyFingerprint: env.memberKeyFingerprint,
      kemCipherText: base64ToBytes(env.kemCipherText),
      wrappedKey: base64ToBytes(env.wrappedKey),
    }));
  expect(bobRotatedEntries).toHaveLength(1);
  await expect(
    unwrapDek(bobRotatedEntries, bobEpoch1SecretKey),
  ).rejects.toThrow();

  const bobLaptopEpoch2Key =
    bobLaptop.heldSecrets().userEncryptionSecretKeys[0];
  if (!bobLaptopEpoch2Key) {
    throw new Error("expected bobLaptop epoch-2 secret key");
  }
  await expect(
    unwrapDek(bobRotatedEntries, bobLaptopEpoch2Key),
  ).resolves.toBeInstanceOf(Uint8Array);

  await expect(activeWorld.restartDevice(bob, bobPhone)).rejects.toThrow(
    "could not log in after restart",
  );
  bob.devices.splice(bob.devices.indexOf(bobPhone), 1);

  // 6. Both Alice and Bob's surviving laptop seamlessly read and write after
  //    automatic rotation + container KEK rematerialization.
  aliceDevice.enterOrganization(sharedOrg.organizationId);
  await until(
    async () =>
      (await readText(aliceDevice, docRef)) ===
      "bob wrote before admin rotation",
    "alice reads Bob's pre-rotation edit",
  );
  const aliceDoc = await readDocument(aliceDevice, docRef);
  if (!aliceDoc) throw new Error("expected alice document store");
  await aliceDoc.setText("alice secret after auto rotation");
  await aliceDevice.idle();

  await until(
    async () =>
      (await readText(bobLaptop, docRef)) ===
      "alice secret after auto rotation",
    "bobLaptop reads Alice's post-rotation edit",
  );
  const bobDocAfterRotation = await readDocument(bobLaptop, docRef);
  if (!bobDocAfterRotation) {
    throw new Error("expected bobLaptop document store after rotation");
  }
  await bobDocAfterRotation.setText("bob wrote after auto rotation");
  await bobLaptop.idle();
  await until(
    async () =>
      (await readText(aliceDevice, docRef)) === "bob wrote after auto rotation",
    "alice reads Bob's post-rotation edit",
  );

  expectNoSecurityIncidents(activeWorld);
}, 180_000);
