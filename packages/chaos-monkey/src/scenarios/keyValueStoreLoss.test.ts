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
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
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

// Gap (#3625): remembered two-factor devices live in the same store. After a
// wipe, a user with two-factor turned on is signed out on every device:
// signing in again is refused with `two_factor_required` until the user enters
// a code. An edit made while signed out shows in the open document but is
// never saved or sent, so once the user signs in no other device receives it,
// and the device that made it loses it when it restarts.
test("gap (#3625): a key-value store wipe signs out a two-factor user, and edits made meanwhile are lost", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  const setup = await bobDevice.sdk.twoFactor.beginSetup();
  const [recoveryCode] = await bobDevice.sdk.twoFactor.enable(
    currentTotpCode(setup.secret),
    { rememberDevice: true },
  );
  if (!recoveryCode) throw new Error("Expected a recovery code");
  wipeKeyValueStore();

  const store = await readDocument(bobDevice, ref);
  if (!store) throw bobDevice.failure("cannot open the document");
  await bobDevice.idle();
  expect(refusalCodes(bobDevice)).toContain("two_factor_required");
  expect(bobDevice.sdk.session.isAuthenticated).toBe(false);
  await store.setText("seed\nheld\n");
  await bobDevice.idle();
  expect(store.getSnapshot().text).toBe("seed\nheld\n");

  expect(
    await bobDevice.sdk.session.login(undefined, {
      code: recoveryCode,
      method: "recovery_code",
      rememberDevice: true,
    }),
  ).toBe(true);
  await store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await bobDevice.idle();
  expect(await readText(aliceDevice, ref)).toBe("seed\n");
  const restarted = await world.restartDevice(bob, bobDevice);
  expect(await readText(restarted, ref)).toBe("seed\n");

  await world.editDocument(bob, document, "seed\nafter sign-in\n", restarted);
  await world.editDocument(alice, document, "seed\nafter sign-in\nalice\n");
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);
