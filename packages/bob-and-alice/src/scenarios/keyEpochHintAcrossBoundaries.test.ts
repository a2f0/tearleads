import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { keepPersistentDeviceBacking } from "../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { startTrial } from "../harness/startTrial";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";
import {
  connectRealtime,
  expectDeviceReadThenRekeyBeforeWrite,
} from "./realtimeObserver.testUtils";

keepPersistentDeviceBacking(
  "restarts enrolled devices and inspects organization_key_looks via SQL",
);

const LINK_ORIGIN = "https://app.example.test";
const DIRECTORY = /\/organizations\/[^/]+\/read-model/u;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function enrollTwoDeviceUser(current: World, name: string) {
  const user = await current.register(name);
  const laptop = await current.restartDevice(user);
  const phone = await current.restartDevice(
    user,
    await current.newDevice(user),
  );
  return { laptop, phone, user };
}

async function removePhoneDevice(user: User, laptop: Device, phone: Device) {
  const sessions = await phone.sdk.session.listSessions();
  const phoneId = sessions.find(({ isCurrent }) => isCurrent)?.deviceId;
  if (!phoneId) throw phone.failure("missing current phone deviceId");
  expect((await laptop.sdk.devices.remove(phoneId)).status).toBe("removed");
  user.devices.splice(user.devices.indexOf(phone), 1);
  phone.dispose();
}

test("an online administrator viewing another org still rotates a member's new key immediately via user_key_epoch_changed", async () => {
  const current = await World.create({ fastKeyRotation: true });
  world = current;

  const alice = await current.register("alice");
  const {
    user: carol,
    laptop: carolLaptop,
    phone: carolPhone,
  } = await enrollTwoDeviceUser(current, "carol");
  const dave = await current.register("dave");
  let aliceDevice = await current.restartDevice(alice);
  const alicePersonalOrgId =
    aliceDevice.sdk.runtime.input().auth.defaultOrganizationId;
  if (!alicePersonalOrgId) {
    throw new Error("expected alice personal defaultOrganizationId");
  }
  const daveDevice = dave.devices[0];
  if (!daveDevice) throw new Error("expected dave's device");

  const sharedOrg = await aliceDevice.sdk.session.createOrganization({
    organizationProfileName: "Shared Team",
  });
  if (!sharedOrg) throw new Error("expected shared org creation");
  aliceDevice.enterOrganization(sharedOrg.organizationId);
  await startTrial(aliceDevice);
  await aliceDevice.sdk.userIdentities.verifyLink(
    await carolLaptop.sdk.userIdentities.createLink(LINK_ORIGIN),
  );
  const [, membersId] = await loadBuiltinGroupIds(aliceDevice);
  await aliceDevice.sdk.organizations.addUserToGroup({
    expectedGroupName: "Members",
    groupId: membersId,
    targetUserId: carol.userId,
  });
  // Restart Alice once so `/organization-memberships` follows both her personal
  // org and Shared Team before we test online cross-org wake-up.
  aliceDevice = await current.restartDevice(alice, aliceDevice);
  aliceDevice.enterOrganization(sharedOrg.organizationId);
  await aliceDevice.sdk.organizations.loadDirectoryAndGroups();

  const finishedLooks = () =>
    aliceDevice.storage.sql.all(
      'SELECT 1 FROM "organization_key_looks" WHERE "organization_id" = ?',
      [sharedOrg.organizationId],
    );
  await until(() => finishedLooks().length > 0, "alice initial look", 90_000);
  await aliceDevice.idle();
  expect(await readMemberKeyEpoch(aliceDevice, membersId, carol.userId)).toBe(
    1,
  );

  // Switch Alice's active organization away from Shared Team to her personal org
  // so her WebSocket `known_organizations` no longer subscribes to Shared Team.
  aliceDevice.enterOrganization(alicePersonalOrgId);
  await aliceDevice.sdk.organizations.loadDirectoryAndGroups();
  await aliceDevice.idle();

  const daveObserver = await connectRealtime(daveDevice);
  const aliceObserver = await connectRealtime(aliceDevice);
  try {
    const historyFrom = aliceDevice.transport.history.length;
    await removePhoneDevice(carol, carolLaptop, carolPhone);

    // Observer confirms the public frame shape carries zero routing metadata.
    const receivedHint = await aliceObserver.waitForFrame(
      0,
      (frame) =>
        frame.type === "user_key_epoch_changed" &&
        frame.userId === carol.userId,
      "alice observer to receive user_key_epoch_changed",
    );
    expect(receivedHint).toEqual({
      keyEpoch: 2,
      type: "user_key_epoch_changed",
      userId: carol.userId,
    });

    // Without switching back to Shared Team, disconnecting, or waiting 24h,
    // Alice rotates Members in Shared Team to Carol's verified epoch 2.
    await until(
      async () =>
        (await readMemberKeyEpoch(aliceDevice, membersId, carol.userId)) === 2,
      "alice to rotate Shared Team Members while viewing personal org",
      90_000,
    );

    const sharedDirectoryReads = aliceDevice.transport.history
      .slice(historyFrom)
      .filter(
        (entry) =>
          entry.path.includes(
            `/organizations/${sharedOrg.organizationId}/read-model`,
          ) && entry.status === 200,
      );
    expect(sharedDirectoryReads).toEqual([]);

    // Unrelated user Dave must never receive Carol's key-epoch hint.
    expect(
      daveObserver.frames.filter(
        (frame) => frame.type === "user_key_epoch_changed",
      ),
    ).toEqual([]);
  } finally {
    aliceObserver.close();
    daveObserver.close();
  }

  expectNoSecurityIncidents(current);
}, 240_000);

test("a connected direct-grant writer wakes via user_key_epoch_changed and rekeys on its next write without reading the org directory", async () => {
  const current = await World.create();
  world = current;

  const {
    user: alice,
    laptop,
    phone,
  } = await enrollTwoDeviceUser(current, "alice");
  const bob = await current.register("bob");
  const eve = await current.register("eve");
  const writer = bob.devices[0];
  const eveDevice = eve.devices[0];
  if (!writer || !eveDevice) throw new Error("expected bob and eve devices");

  await current.addToOrganization(bob, alice);
  const root = current.root(bob);
  const folder = await current.createFolder(bob, root, "Direct Hint Folder");
  await current.shareWithUser(bob, folder, alice);
  await current.createDocument(bob, folder, "before");
  await writer.idle();

  // Block both admin background rotation AND org read-model directory fetches so
  // only the `user_key_epoch_changed` realtime hint can wake Bob's writer.
  writer.transport.overrideResponses(
    ({ path }) =>
      path.startsWith("/principals/organization/") || DIRECTORY.test(path),
    () => new Response("Unavailable", { status: 503 }),
  );

  const bobObserver = await connectRealtime(writer);
  await bobObserver.declare([root.id]);
  const eveObserver = await connectRealtime(eveDevice);
  try {
    const removalFrom = writer.transport.history.length;
    await removePhoneDevice(alice, laptop, phone);

    await bobObserver.waitForFrame(
      0,
      (frame) =>
        frame.type === "user_key_epoch_changed" &&
        frame.userId === alice.userId &&
        frame.keyEpoch === 2,
      "bob observer to receive user_key_epoch_changed for alice",
    );
    await writer.idle();

    const writtenFrom = writer.transport.history.length;
    const written = await current.createDocument(bob, folder, "after");
    const devicesPath = `/auth/device-states/${alice.userId}`;
    expectDeviceReadThenRekeyBeforeWrite(
      writer,
      writtenFrom,
      alice.userId,
      folder.id,
    );

    // Zero successful directory reads occurred after the removal.
    expect(
      writer.transport.history
        .slice(removalFrom)
        .filter((entry) => entry.status === 200 && DIRECTORY.test(entry.path)),
    ).toEqual([]);

    await until(
      async () =>
        (await readText(laptop, current.documentRef(written))) === "after",
      "alice laptop to read document written after key-epoch hint rekey",
    );

    // A subsequent write on the same connection must not re-fetch Alice's chain.
    const secondWriteFrom = writer.transport.history.length;
    await current.createDocument(bob, folder, "after-2");
    expect(
      writer.transport.history
        .slice(secondWriteFrom)
        .filter(({ path }) => path.includes(devicesPath)),
    ).toEqual([]);

    expect(
      eveObserver.frames.filter(
        (frame) => frame.type === "user_key_epoch_changed",
      ),
    ).toEqual([]);
  } finally {
    bobObserver.close();
    eveObserver.close();
  }

  expectNoSecurityIncidents(current);
}, 240_000);
