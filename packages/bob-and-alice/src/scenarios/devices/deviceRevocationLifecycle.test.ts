import { afterEach, expect, test } from "bun:test";
import { unwrapDek } from "@tearleads/crypto";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

keepPersistentDeviceBacking(
  "restarts enrolled devices and inspects heldSecrets via SQL",
);

let world: World | null = null;
/**
 * Devices removed from an account while still running. The world no longer
 * holds them, so the scenario disposes them, and their storage, itself.
 */
const removedWhileRunning: Device[] = [];

afterEach(() => {
  world?.dispose();
  world = null;
  for (const device of removedWhileRunning.splice(0)) device.dispose();
});

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

async function currentDeviceId(device: Device): Promise<string | null> {
  const sessions = await device.sdk.session.listSessions();
  return sessions.find((session) => session.isCurrent)?.deviceId ?? null;
}

interface ContainerKekWrap {
  readonly kemCipherText: string;
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
  readonly recipientKeyFingerprint: string;
  readonly recipientKind: string;
  readonly wrappedKey: string;
}

async function fetchDirectUserContainerWrap(
  device: Device,
  containerId: string,
  userId: string,
): Promise<ContainerKekWrap> {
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
        containerKeks: Array<{
          wraps: readonly ContainerKekWrap[];
        }>;
      };
    }>;
  };
  const latest = body.results[0]?.projection?.containerKeks.at(-1);
  const wrap = latest?.wraps.find(
    (entry) => entry.recipientKind === "user" && entry.recipientId === userId,
  );
  if (!wrap) {
    throw new Error(
      `missing direct-user KEK wrap for ${userId} on ${containerId}`,
    );
  }
  return wrap;
}

test("removed device keeps pre-removal history readable, fails to decrypt post-removal shares, supports self-removal, and allows cold phrase recovery", async () => {
  const activeWorld = await World.create();
  world = activeWorld;

  const alice = await activeWorld.register("alice");
  const bob = await activeWorld.register("bob");
  const aliceRoot = activeWorld.root(alice);
  const bobRoot = activeWorld.root(bob);
  const [bobDevice] = bob.devices;
  if (!bobDevice) throw new Error("expected bob device");
  const bobPersonalOrgId =
    bobDevice.sdk.runtime.input().auth.defaultOrganizationId;
  if (!bobPersonalOrgId) throw new Error("expected bob personal org id");

  await activeWorld.addToOrganization(alice, bob);

  const aliceLaptop = await activeWorld.restartDevice(alice);
  const alicePhone = await activeWorld.restartDevice(
    alice,
    await activeWorld.newDevice(alice),
  );
  const aliceTablet = await activeWorld.restartDevice(
    alice,
    await activeWorld.newDevice(alice),
  );
  const alicePersonalOrgId =
    aliceLaptop.sdk.runtime.input().auth.defaultOrganizationId;
  if (!alicePersonalOrgId) throw new Error("expected alice personal org id");

  const laptopId = await currentDeviceId(aliceLaptop);
  const phoneId = await currentDeviceId(alicePhone);
  const tabletId = await currentDeviceId(aliceTablet);
  if (!laptopId || !phoneId || !tabletId) {
    throw new Error("expected enrolled device ids");
  }

  // Capture phone's epoch-1 user encryption secret key before removal.
  const phoneEpoch1SecretKey = alicePhone
    .heldSecrets()
    .userEncryptionSecretKeys.at(-1);
  if (!phoneEpoch1SecretKey) {
    throw new Error("expected phone epoch-1 user encryption secret key");
  }

  // 1. Pre-removal history: phone writes an edit to a shared document.
  const sharedFolder = await activeWorld.createFolder(
    alice,
    aliceRoot,
    "PreRemoval",
  );
  const sharedDoc = await activeWorld.createDocument(
    alice,
    sharedFolder,
    "initial",
  );
  await activeWorld.shareWithUser(alice, sharedFolder, bob);
  await until(
    async () =>
      (await readText(alicePhone, activeWorld.documentRef(sharedDoc))) ===
      "initial",
    "alicePhone reads initial shared document",
  );
  const phoneDocStore = await readDocument(
    alicePhone,
    activeWorld.documentRef(sharedDoc),
  );
  if (!phoneDocStore) throw new Error("expected phone document store");
  await phoneDocStore.setText("written by phone before removal");
  await alicePhone.idle();

  // 2. Laptop removes phone (advances Alice's userKeyEpoch 1 -> 2).
  await expect(aliceLaptop.sdk.devices.remove(phoneId)).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  removedWhileRunning.push(
    ...alice.devices.splice(alice.devices.indexOf(alicePhone), 1),
  );

  // Pre-removal history written by the now-removed phone stays verifiable & readable.
  bobDevice.enterOrganization(alicePersonalOrgId);
  await until(
    async () =>
      (await readText(bobDevice, activeWorld.documentRef(sharedDoc))) ===
      "written by phone before removal",
    "bob still verifies and reads phone's pre-removal edit after removal",
  );
  await until(
    async () =>
      (await readText(aliceLaptop, activeWorld.documentRef(sharedDoc))) ===
      "written by phone before removal",
    "aliceLaptop still verifies and reads phone's pre-removal edit after removal",
  );

  // 3. Post-removal decrypt failure: Bob creates and shares a brand-new folder
  //    directly with Alice after removal (targets Alice's userKeyEpoch 2).
  bobDevice.enterOrganization(bobPersonalOrgId);
  await activeWorld.addToOrganization(bob, alice);
  const bobPostRemovalFolder = await activeWorld.createFolder(
    bob,
    bobRoot,
    "PostRemovalSecret",
  );
  const bobPostRemovalDoc = await activeWorld.createDocument(
    bob,
    bobPostRemovalFolder,
    "epoch-2 secret payload",
  );
  await activeWorld.shareWithUser(bob, bobPostRemovalFolder, alice);

  // Alice's surviving laptop unwraps and reads Bob's post-removal share.
  aliceLaptop.enterOrganization(bobPersonalOrgId);
  await until(
    async () =>
      (await readText(
        aliceLaptop,
        activeWorld.documentRef(bobPostRemovalDoc),
      )) === "epoch-2 secret payload",
    "surviving laptop reads post-removal direct-user share",
  );
  aliceLaptop.enterOrganization(alicePersonalOrgId);

  // Direct cryptographic proof: the new folder's KEK wrap targets Alice's
  // epoch-2 user encryption key (different fingerprint from epoch 1), laptop's
  // epoch-2 secret unwraps it, and phone's epoch-1 secret rejects both on
  // recipient-fingerprint check and when ML-KEM decapsulation is forced.
  const aliceChainRes = await fetch(
    `${bobDevice.apiOrigin}/auth/device-states/${alice.userId}?afterVersion=0`,
    {
      headers: { authorization: `Bearer ${bobDevice.sdk.session.authToken}` },
    },
  );
  expect(aliceChainRes.status).toBe(200);
  const aliceChainBody = (await aliceChainRes.json()) as {
    links: Array<{
      state: { keyEpoch: number; userEncryptionKeyFingerprint: string };
    }>;
  };
  const epoch1Fp = aliceChainBody.links.find((l) => l.state.keyEpoch === 1)
    ?.state.userEncryptionKeyFingerprint;
  const epoch2Fp = aliceChainBody.links.find((l) => l.state.keyEpoch === 2)
    ?.state.userEncryptionKeyFingerprint;
  if (!epoch1Fp || !epoch2Fp) {
    throw new Error("expected Alice epoch-1 and epoch-2 key fingerprints");
  }
  const wrap = await fetchDirectUserContainerWrap(
    bobDevice,
    bobPostRemovalFolder.id,
    alice.userId,
  );
  expect(wrap.recipientKeyFingerprint).toBe(epoch2Fp);
  expect(wrap.recipientKeyFingerprint).not.toBe(epoch1Fp);
  const laptopKeys = aliceLaptop.heldSecrets().userEncryptionSecretKeys;
  expect(laptopKeys).toHaveLength(2);
  // Newest first: [epoch2, epoch1].
  const laptopEpoch2SecretKey = laptopKeys[0];
  if (!laptopEpoch2SecretKey) {
    throw new Error("expected laptop epoch-2 secret key");
  }
  const unwrapEntries = [
    {
      keyFingerprint: wrap.recipientKeyFingerprint,
      kemCipherText: base64ToBytes(wrap.kemCipherText),
      wrappedKey: base64ToBytes(wrap.wrappedKey),
    },
  ];
  await expect(
    unwrapDek(unwrapEntries, laptopEpoch2SecretKey),
  ).resolves.toBeInstanceOf(Uint8Array);
  await expect(
    unwrapDek(unwrapEntries, phoneEpoch1SecretKey),
  ).rejects.toThrow();
  await expect(
    unwrapDek(
      [
        {
          keyFingerprint: epoch1Fp,
          kemCipherText: base64ToBytes(wrap.kemCipherText),
          wrappedKey: base64ToBytes(wrap.wrappedKey),
        },
      ],
      phoneEpoch1SecretKey,
    ),
  ).rejects.toThrow();

  // 4. Self-removal: tablet removes itself, loses its session, and cannot sign back in.
  await expect(aliceTablet.sdk.devices.remove(tabletId)).resolves.toEqual({
    status: "removed",
    thisInstall: true,
  });
  await expect(activeWorld.restartDevice(alice, aliceTablet)).rejects.toThrow(
    "could not log in after restart",
  );
  alice.devices.splice(alice.devices.indexOf(aliceTablet), 1);
  expect((await aliceLaptop.sdk.devices.list()).map((d) => d.deviceId)).toEqual(
    [laptopId],
  );

  // 5. Cold recovery via 24-word recovery phrase after losing the last device:
  //    laptop removes itself (leaving 0 active devices), then a fresh install
  //    signs in with Alice's recovery phrase, enrolls a new device under a
  //    root-signed successor state, and recovers the retained shared document!
  await expect(aliceLaptop.sdk.devices.remove(laptopId)).resolves.toEqual({
    status: "removed",
    thisInstall: true,
  });
  removedWhileRunning.push(
    ...alice.devices.splice(alice.devices.indexOf(aliceLaptop), 1),
  );

  const recovered = await activeWorld.restartDevice(
    alice,
    await activeWorld.newDevice(alice),
  );
  const recoveredId = await currentDeviceId(recovered);
  if (!recoveredId) throw new Error("expected recovered device id");
  expect(recoveredId).not.toBe(laptopId);
  expect(recoveredId).not.toBe(phoneId);
  expect(recoveredId).not.toBe(tabletId);
  expect((await recovered.sdk.devices.list()).map((d) => d.deviceId)).toEqual([
    recoveredId,
  ]);

  await until(
    async () =>
      (await readText(recovered, activeWorld.documentRef(sharedDoc))) ===
      "written by phone before removal",
    "cold-recovered device unwraps keyring and reads retained document",
  );

  expectNoSecurityIncidents(activeWorld);
}, 300_000);
