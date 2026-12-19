import { afterEach, expect, test } from "bun:test";
import { LEGAL_TERMS_VERSION } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
const extraDevices: Device[] = [];

afterEach(() => {
  for (const device of extraDevices.splice(0)) {
    device.dispose();
  }
  world?.dispose();
  world = null;
});

async function currentDeviceId(device: Device): Promise<string | null> {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  return current?.deviceId ?? null;
}

test("public-key pairing creates a seedless device that reads, writes, pairs a 3rd device, and loses access when removed", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const aliceRoot = world.root(alice);
  const laptop = await world.restartDevice(alice);
  const folder = await world.createFolder(alice, aliceRoot, "Notes");
  const doc = await world.createDocument(alice, folder, "hello from laptop");
  await laptop.idle();

  // Device 2 starts completely blank — no seed phrase, no root private keys.
  const tablet = await world.openBlankDevice("alice-tablet");
  const started = await tablet.sdk.devices.startPairing();
  if (started.status !== "started") {
    throw new Error(`Expected pairing to start: ${started.status}`);
  }

  // Laptop inspects and approves the pairing with a label.
  const inspected = await laptop.sdk.devices.inspectPairing(
    started.pairing.token,
  );
  if (inspected.status !== "ready") {
    throw new Error(`Expected pairing to inspect ready: ${inspected.status}`);
  }
  expect(inspected.candidate.sasCode).toBe(started.pairing.sasCode);

  const approved = await laptop.sdk.devices.approvePairing(
    inspected.candidate,
    { label: "Alice Tablet" },
  );
  expect(approved).toEqual({
    deviceId: inspected.candidate.deviceId,
    status: "approved",
  });

  // Tablet polls, verifies the HMAC approval tag, and finishes pairing.
  const polled = await tablet.sdk.devices.pollPairing(
    started.pairing.pairingId,
  );
  expect(polled).toEqual({
    signingFingerprint: laptop.sdk.identity.signingFingerprint ?? "",
    status: "approved",
    userId: alice.userId,
  });

  const finished = await tablet.sdk.devices.finishPairing(
    started.pairing.pairingId,
  );
  expect(finished).toEqual({
    deviceId: inspected.candidate.deviceId,
    signingFingerprint: laptop.sdk.identity.signingFingerprint ?? "",
    status: "paired",
    userId: alice.userId,
  });
  world.attachDevice(alice, tablet);

  // Tablet is 100% seedless — zero root private keys or seed phrase.
  expect(tablet.sdk.identity.seedPhrase).toBeNull();
  expect(tablet.sdk.identity.signingKeyPair).toBeNull();
  expect(tablet.sdk.identity.encapsulationKeyPair).toBeNull();
  expect(tablet.sdk.identity.rootIdentity).not.toBeNull();
  expect(await currentDeviceId(tablet)).toBe(inspected.candidate.deviceId);

  // Tablet exports a v2 device-backed key package with no root private keys.
  const exported = await tablet.sdk.identity.exportKeyPackage();
  expect(exported.version).toBe(2);

  // Tablet reads Alice's existing document and writes a new update.
  await until(
    async () =>
      (await readText(tablet, world?.documentRef(doc) ?? never())) ===
      "hello from laptop",
    "seedless tablet reads laptop document",
  );
  const tabletDoc = await readDocument(tablet, world.documentRef(doc));
  if (!tabletDoc) throw new Error("Expected tablet document store");
  await tabletDoc.setText("edited by seedless tablet");
  await tablet.idle();

  await until(
    async () =>
      (await readText(laptop, world?.documentRef(doc) ?? never())) ===
      "edited by seedless tablet",
    "laptop reads seedless tablet edit",
  );

  // Seedless tablet can list devices (seeing its own label) and approve a 3rd device!
  const listed = await tablet.sdk.devices.list();
  expect(
    listed.find((d) => d.deviceId === inspected.candidate.deviceId),
  ).toMatchObject({
    isThisInstall: true,
    label: "Alice Tablet",
  });

  const phone = await world.openBlankDevice("alice-phone");
  const phoneStart = await phone.sdk.devices.startPairing();
  if (phoneStart.status !== "started") throw new Error("phone start failed");
  const phoneInspect = await tablet.sdk.devices.inspectPairing(
    phoneStart.pairing.token,
  );
  if (phoneInspect.status !== "ready") throw new Error("phone inspect failed");
  expect(
    await tablet.sdk.devices.approvePairing(phoneInspect.candidate, {
      label: "Alice Phone",
    }),
  ).toEqual({
    deviceId: phoneInspect.candidate.deviceId,
    status: "approved",
  });
  expect(
    await phone.sdk.devices.pollPairing(phoneStart.pairing.pairingId),
  ).toMatchObject({ status: "approved", userId: alice.userId });
  expect(
    await phone.sdk.devices.finishPairing(phoneStart.pairing.pairingId),
  ).toMatchObject({
    deviceId: phoneInspect.candidate.deviceId,
    status: "paired",
  });
  world.attachDevice(alice, phone);
  expect(phone.sdk.identity.signingKeyPair).toBeNull();

  // Restarting the seedless tablet signs back in with its device key via v2 package.
  const restartedTablet = await world.restartDevice(alice, tablet);
  expect(restartedTablet.sdk.identity.signingKeyPair).toBeNull();
  expect(await currentDeviceId(restartedTablet)).toBe(
    inspected.candidate.deviceId,
  );

  // Removing the tablet terminates its access and prevents re-login (no root fallback).
  await expect(
    laptop.sdk.devices.remove(inspected.candidate.deviceId),
  ).resolves.toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  await expect(world.restartDevice(alice, restartedTablet)).rejects.toThrow(
    "could not log in after restart",
  );
  alice.devices.splice(alice.devices.indexOf(restartedTablet), 1);

  // Surviving seedless phone restarts after epoch rotation (1 -> 2), unwraps the
  // rotated keyring, stays seedless, and continues reading and writing documents.
  const restartedPhone = await world.restartDevice(alice, phone);
  expect(restartedPhone.sdk.identity.seedPhrase).toBeNull();
  expect(restartedPhone.sdk.identity.signingKeyPair).toBeNull();
  expect(restartedPhone.sdk.identity.encapsulationKeyPair).toBeNull();
  expect(await currentDeviceId(restartedPhone)).toBe(
    phoneInspect.candidate.deviceId,
  );
  await until(
    async () =>
      (await readText(restartedPhone, world?.documentRef(doc) ?? never())) ===
      "edited by seedless tablet",
    "restarted seedless phone reads doc after epoch rotation",
  );
  const phoneDoc = await readDocument(restartedPhone, world.documentRef(doc));
  if (!phoneDoc) throw new Error("Expected restarted phone document store");
  await phoneDoc.setText("edited by restarted seedless phone at epoch 2");
  await restartedPhone.idle();
  await until(
    async () =>
      (await readText(laptop, world?.documentRef(doc) ?? never())) ===
      "edited by restarted seedless phone at epoch 2",
    "laptop reads restarted seedless phone epoch-2 edit",
  );

  expectNoSecurityIncidents(world);
}, 180_000);

test("explicit cold recovery mints a new device, discards root keys, and optionally removes old devices", async () => {
  world = await World.create();
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x55),
  );

  // Register a seed-backed user on device 1.
  const first = await world.openBlankDevice("recovery-first");
  extraDevices.push(first);
  await first.sdk.identity.importSeedPhrase(seedPhrase);
  await first.sdk.session.bootstrapLocalRootContainer();
  const registered = await first.sdk.session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  if (
    !registered ||
    "status" in registered ||
    !(await first.sdk.session.login(registered.challenge))
  ) {
    throw new Error("Failed to register seed-backed account");
  }
  const initialDevices = await first.sdk.devices.list();
  expect(initialDevices).toHaveLength(1);
  const firstDeviceId = initialDevices[0]?.deviceId ?? "";

  // Cold-recover on a brand-new blank device, revoking all prior devices.
  const recovered = await world.openBlankDevice("recovery-second");
  extraDevices.push(recovered);
  const outcome = await recovered.sdk.devices.recoverWithSeedPhrase(
    seedPhrase,
    { label: "Recovered Laptop", removeOtherDevices: true },
  );
  expect(outcome).toMatchObject({
    removedDeviceCount: 1,
    status: "recovered",
    userId: registered.userId,
  });
  if (outcome.status !== "recovered") throw new Error("recovery failed");
  expect(outcome.deviceId).not.toBe(firstDeviceId);

  // Root private keys and seed phrase were immediately discarded!
  expect(recovered.sdk.identity.seedPhrase).toBeNull();
  expect(recovered.sdk.identity.signingKeyPair).toBeNull();
  expect(recovered.sdk.identity.encapsulationKeyPair).toBeNull();
  expect(recovered.sdk.identity.rootIdentity).not.toBeNull();
  expect(await currentDeviceId(recovered)).toBe(outcome.deviceId);

  // Only the newly recovered device remains active, with its label.
  expect(await recovered.sdk.devices.list()).toMatchObject([
    {
      deviceId: outcome.deviceId,
      isThisInstall: true,
      label: "Recovered Laptop",
    },
  ]);

  // The old devices still hold the first key, so the recovered install rotates
  // the user's own groups to the new one.
  const groupIds = await loadBuiltinGroupIds(recovered);
  await until(async () => {
    const epochs = await Promise.all(
      groupIds.map((id) => readMemberKeyEpoch(recovered, id, outcome.userId)),
    );
    return epochs.every((epoch) => epoch === 2);
  }, "the recovered install to rotate Admins and Members to the new key");

  expect(first.incidents).toEqual([]);
  expect(recovered.incidents).toEqual([]);
}, 180_000);

test("seedless paired devices can create organizations, create groups, share containers with groups, and request to leave organizations", async () => {
  const activeWorld = await World.create();
  world = activeWorld;
  const alice = await activeWorld.register("alice");
  const bob = await activeWorld.register("bob");
  const aliceLaptop = await activeWorld.restartDevice(alice);
  const bobLaptop = await activeWorld.restartDevice(bob);

  // Pair seedless devices for both Alice and Bob.
  async function pairSeedless(
    user: typeof alice,
    approver: typeof aliceLaptop,
    name: string,
  ) {
    const blank = await activeWorld.openBlankDevice(name);
    extraDevices.push(blank);
    const started = await blank.sdk.devices.startPairing();
    if (started.status !== "started") throw new Error("startPairing failed");
    const inspected = await approver.sdk.devices.inspectPairing(
      started.pairing.token,
    );
    if (inspected.status !== "ready") throw new Error("inspectPairing failed");
    const approved = await approver.sdk.devices.approvePairing(
      inspected.candidate,
      { label: name },
    );
    if (approved.status !== "approved") {
      throw new Error("approvePairing failed");
    }
    const polled = await blank.sdk.devices.pollPairing(
      started.pairing.pairingId,
    );
    if (polled.status !== "approved") throw new Error("pollPairing failed");
    const finished = await blank.sdk.devices.finishPairing(
      started.pairing.pairingId,
    );
    if (finished.status !== "paired") throw new Error("finishPairing failed");
    activeWorld.attachDevice(user, blank);
    expect(blank.sdk.identity.signingKeyPair).toBeNull();
    expect(blank.sdk.identity.encapsulationKeyPair).toBeNull();
    return blank;
  }

  const alicePaired = await pairSeedless(alice, aliceLaptop, "alice-paired");
  const bobPaired = await pairSeedless(bob, bobLaptop, "bob-paired");

  // 1. Seedless paired Alice creates a brand-new organization (no root keys).
  const createdOrg = await alicePaired.sdk.session.createOrganization({
    organizationProfileName: "Seedless Team",
  });
  expect(createdOrg).not.toBeNull();
  if (!createdOrg) throw new Error("seedless createOrganization returned null");
  alicePaired.enterOrganization(createdOrg.organizationId);
  await alicePaired.sdk.organizations.startTrial();
  await alicePaired.idle();

  // 2. Seedless paired Alice creates a group, adds Bob, and shares a folder
  //    with the group using her device signer + user encryption key.
  const createdGroup =
    await alicePaired.sdk.organizations.createGroup("Editors");
  const bobLink = await bobLaptop.sdk.userIdentities.createLink(
    "https://app.example.test",
  );
  await alicePaired.sdk.userIdentities.verifyLink(bobLink);
  const directory =
    createdGroup.directoryAndGroups ??
    (await alicePaired.sdk.organizations.loadDirectoryAndGroups());
  if (!directory?.memberGroupId) throw new Error("expected memberGroupId");
  await alicePaired.sdk.organizations.addUserToGroup({
    expectedGroupName: "Members",
    groupId: directory.memberGroupId,
    targetUserId: bob.userId,
  });
  await alicePaired.sdk.organizations.addUserToGroup({
    expectedGroupName: "Editors",
    groupId: createdGroup.groupId,
    targetUserId: bob.userId,
  });

  const tree = await alicePaired.tree();
  const folder = await tree.createChild(
    createdOrg.containerId,
    "Seedless Shared",
  );
  if (!folder) throw new Error("seedless createContainer failed");
  await alicePaired.idle();
  const shared = await tree.shareWithGroup(
    folder.id,
    createdGroup.groupId,
    "read",
    { expectedGroupName: "Editors" },
  );
  expect(shared).toBe(true);
  await alicePaired.idle();

  // 3. Seedless paired Bob submits a device-signed leave request for the org.
  await bobPaired.sdk.organizations.memberships.refresh();
  const leaveResult =
    await bobPaired.sdk.organizations.memberships.setLeaveRequested(
      createdOrg.organizationId,
      true,
    );
  expect(leaveResult).toMatchObject({ status: "updated" });
  expectNoSecurityIncidents(activeWorld);
}, 180_000);

function never(): never {
  throw new Error("the world ended");
}
