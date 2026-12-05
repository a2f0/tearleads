import { afterEach, expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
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
