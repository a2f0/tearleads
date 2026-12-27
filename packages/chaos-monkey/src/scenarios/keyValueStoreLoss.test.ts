import { afterEach, expect, test } from "bun:test";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
import { currentTotpCode } from "@tearleads/bob-and-alice/harness/totp";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { refusalCodes, sharedFolder } from "../harness/sharedFolder";
import { wipeKeyValueStore } from "../harness/storageLoss";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Sessions live in the key-value store, apart from the database. When it is
// wiped, each device's next request is refused with `session_refresh_required`;
// the device signs in again with its own keys and carries on, losing nothing
// and recording no incident.
test("devices sign in again after the key-value store is wiped", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } = await sharedFolder(
    world,
    { persistentAlice: true },
  );
  wipeKeyValueStore();

  await world.editDocument(alice, document, "seed\nafter wipe\n");
  await world.editDocument(bob, document, "seed\nafter wipe\nbob\n");
  expect(refusalCodes(aliceDevice)).toContain("session_refresh_required");
  expect(refusalCodes(bobDevice)).toContain("session_refresh_required");

  await world.restartDevice(alice);
  await world.newDevice(bob);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);

// Remembered two-factor devices live in the same store. After a wipe, a user
// with two-factor turned on is signed out on every device: signing in again is
// refused with `two_factor_required` until the user enters a code. Edits made
// meanwhile are kept on the device and land once the user signs in.
test("a key-value store wipe signs out a two-factor user until they enter a code", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } = await sharedFolder(
    world,
    { persistentBob: true },
  );
  const ref = world.documentRef(document);
  const setup = await bobDevice.sdk.twoFactor.beginSetup();
  const [recoveryCode] = await bobDevice.sdk.twoFactor.enable(
    currentTotpCode(setup.secret),
    { rememberDevice: true },
  );
  if (!recoveryCode) throw new Error("Expected a recovery code");
  wipeKeyValueStore();

  expect(await readText(bobDevice, ref)).toBe("seed\n");
  await bobDevice.idle();
  expect(refusalCodes(bobDevice)).toContain("two_factor_required");
  expect(bobDevice.sdk.session.isAuthenticated).toBe(false);
  // A harness store keeps the runtime it was opened with, while the app's
  // provider moves its stores to each new one, so open the document again
  // now that the device is signed out.
  const signedOut = await readDocument(bobDevice, ref);
  if (!signedOut) throw bobDevice.failure("cannot open the document");
  await signedOut.setText("seed\nheld\n");
  await bobDevice.idle();

  expect(
    await bobDevice.sdk.session.login(undefined, {
      code: recoveryCode,
      method: "recovery_code",
      rememberDevice: true,
    }),
  ).toBe(true);
  expect(await readText(bobDevice, ref)).toBe("seed\nheld\n");
  await bobDevice.idle();
  await until(
    async () => (await readText(aliceDevice, ref)) === "seed\nheld\n",
    "Bob's edit made while signed out to reach Alice",
  );
  world.model.edit(document.documentId, bob.userId, "seed\nheld\n");
  await world.restartDevice(bob, bobDevice);
  await world.editDocument(alice, document, "seed\nheld\nalice\n");
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);
