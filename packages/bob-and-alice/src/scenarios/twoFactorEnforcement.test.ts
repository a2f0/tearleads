import { afterEach, expect, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import { readDocument, readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { currentTotpCode } from "../harness/totp";
import { documentWrite } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// When an organization administrator requires two-factor authentication for a
// member, that member's existing non-2FA session gets 403
// `organization_two_factor_required` on org routes while keeping its local
// projection and queued edits intact. Turning on TOTP verifies the session and
// automatically re-requests domain sync lanes so the held edit lands, a
// remembered device token lets restarts sign back in without a new code, and
// a fresh install must supply a second factor (such as a recovery code).
test("organization two-factor enforcement holds queued edits until TOTP enrollment and gates fresh logins", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob", { persistent: true });
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "v1\n");
  await world.shareWithUser(alice, folder, bob);

  const aliceDevice = alice.devices[0];
  const bobDevice = bob.devices[0];
  if (!aliceDevice || !bobDevice) throw new Error("Expected original devices");
  const bobStore = await readDocument(bobDevice, world.documentRef(document));
  if (!bobStore) throw bobDevice.failure("cannot open shared document");
  expect(bobStore.getSnapshot().text).toBe("v1\n");

  // Alice requires two-factor authentication for Bob on her organization roster.
  const roster = await aliceDevice.sdk.organizations.setRosterTwoFactorRequired(
    bob.userId,
    true,
  );
  expect(roster?.twoFactorRequired).toBe(true);

  // Bob edits a document AND creates a subfolder under his unverified session:
  // the API refuses both with 403 `organization_two_factor_required`. His edit
  // stays queued and his new folder is parked as denied (`two_factor_required`).
  const beforeRefusal = bobDevice.transport.history.length;
  await bobStore.setText("v1\nbob queued under 2fa\n");
  const blockedFolder = await (await bobDevice.tree()).createChild(
    folder.id,
    "Blocked Under 2FA",
  );
  if (!blockedFolder) {
    throw bobDevice.failure("could not stage subfolder under 2FA enforcement");
  }
  await bobDevice.idle();
  expect(
    bobDevice.transport.history
      .slice(beforeRefusal)
      .some(
        ({ status, errorCode }) =>
          status === 403 && errorCode === "organization_two_factor_required",
      ),
  ).toBe(true);
  const pendingBeforeEnable = await bobDevice.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  expect(
    pendingBeforeEnable.some((item) => item.remoteId === document.documentId),
  ).toBe(true);
  expect(
    pendingBeforeEnable.some(
      (item) =>
        (item.remoteId === blockedFolder.id ||
          item.localId === blockedFolder.id) &&
        item.primaryRefusalCode === "two_factor_required",
    ),
  ).toBe(true);
  expect(bobStore.getSnapshot().text).toBe("v1\nbob queued under 2fa\n");
  expect(await readText(aliceDevice, world.documentRef(document))).toBe("v1\n");

  // Bob enrolls TOTP with `rememberDevice: true`. Enabling 2FA verifies the
  // session and wakes both his held edit and his parked folder write without
  // manual Retry or re-login.
  const setup = await bobDevice.sdk.twoFactor.beginSetup();
  const recoveryCodes = await bobDevice.sdk.twoFactor.enable(
    currentTotpCode(setup.secret),
    { rememberDevice: true },
  );
  expect(recoveryCodes.length).toBeGreaterThan(0);
  expect(bobDevice.sdk.twoFactor.snapshot?.sessionVerified).toBe(true);
  expect(bobDevice.sdk.session.snapshot.twoFactorDeviceToken).not.toBeNull();

  await until(async () => {
    const pending = await bobDevice.sdk.containerContents
      .documentQueries()
      .listPendingWrites();
    return (
      !pending.some((item) => item.remoteId === document.documentId) &&
      !pending.some(
        (item) =>
          item.remoteId === blockedFolder.id ||
          item.localId === blockedFolder.id,
      )
    );
  }, "Bob's held edit and parked folder create to sync after enabling 2FA");
  await bobDevice.idle();
  expect(
    bobDevice.transport.history
      .slice(beforeRefusal)
      .filter(documentWrite(document.documentId))
      .some(({ status }) => status === 200),
  ).toBe(true);
  expect(await readText(aliceDevice, world.documentRef(document))).toBe(
    "v1\nbob queued under 2fa\n",
  );
  await until(
    async () =>
      (await aliceDevice.tree())
        .getSnapshot()
        .nodes.some((node) => node.id === blockedFolder.id),
    "Alice to receive Bob's previously parked subfolder after 2FA enable",
  );

  // Restarting Bob's remembered device signs back in via its device token.
  const restartedBob = await world.restartDevice(bob, bobDevice);
  expect(restartedBob.sdk.session.isAuthenticated).toBe(true);
  await world.editDocument(
    bob,
    document,
    "v1\nbob queued under 2fa\nafter remembered restart\n",
    restartedBob,
  );
  expect(await readText(aliceDevice, world.documentRef(document))).toBe(
    "v1\nbob queued under 2fa\nafter remembered restart\n",
  );

  // A fresh install of Bob without a second factor is refused with
  // `TwoFactorLoginError`, and succeeds once given a recovery code.
  const freshDevice = await world.openBlankDevice("bob-2fa-fresh");
  try {
    await freshDevice.sdk.identity.setKeyPairs(bob.keys);
    const refusal = await freshDevice.sdk.session
      .login()
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TwoFactorLoginError);
    expect((refusal as TwoFactorLoginError).code).toBe("two_factor_required");

    const [recoveryCode] = recoveryCodes;
    if (!recoveryCode) throw new Error("Expected at least one recovery code");
    expect(
      await freshDevice.sdk.session.login(undefined, {
        code: recoveryCode,
        method: "recovery_code",
        rememberDevice: false,
      }),
    ).toBe(true);
    const status = await freshDevice.sdk.twoFactor.status();
    expect(status.enabled).toBe(true);
    expect(status.sessionVerified).toBe(true);
    expect(status.recoveryCodesRemaining).toBe(recoveryCodes.length - 1);
    expect(freshDevice.incidents).toEqual([]);
  } finally {
    freshDevice.dispose();
  }
  expectNoSecurityIncidents(world);
}, 240_000);
