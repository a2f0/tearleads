import { afterEach, expect, test } from "bun:test";
import { readDocument, readText } from "../harness/documentReads";
import { keepPersistentDeviceBacking } from "../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  encodeVersionVectorCounters,
  mergeVersionVectors,
} from "../harness/versionVectors";
import { World } from "../harness/world";

keepPersistentDeviceBacking(
  "restarts an offline writer, forges queued spans, and inspects voided errors via SQL",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const VOIDED = "Documents: sync update voided";

function voidReports(device: { errors: readonly { message: unknown }[] }) {
  return device.errors.filter(({ message }) => message === VOIDED).length;
}

// Every committed update of the document declares an operation its payload
// does not carry, so a reader voids all of them and holds an empty document.
// Unlinking still rotates the content key cleanly via the sealed DEK keyring,
// and fresh installs across one or more rotations void the forged update once
// and read every honest edit.
test("a reader unlinks a document whose every update it voided", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const team = await world.createFolder(alice, world.root(alice), "Team");
  const handoff = await world.createFolder(alice, world.root(alice), "Handoff");
  const document = await world.createDocument(alice, team, "");
  await world.shareWithUser(alice, team, bob);
  await world.shareWithUser(alice, handoff, bob);
  await world.linkDocument(alice, document, handoff);
  const reader = bob.devices[0];
  if (!reader) throw new Error("Expected Bob's device");
  expect(await readText(reader, world.documentRef(document))).toBe("");

  const offline = alice.devices[0];
  if (!offline) throw new Error("Expected Alice's device");
  const liarStore = await readDocument(offline, world.documentRef(document));
  if (!liarStore) throw offline.failure("cannot open the document");
  offline.setOnline(false);
  await liarStore.setText("alice\n");
  const liar = await world.restartDevice(alice, offline, false);
  expect(
    await liar.forgeQueuedUpdateSpans(({ end, start }) => ({
      end: mergeVersionVectors([
        end,
        encodeVersionVectorCounters({ "4242": 7 }),
      ]),
      start,
    })),
  ).toBeGreaterThan(0);
  liar.setOnline(true);
  await readDocument(liar, world.documentRef(document));
  await liar.idle();

  expect(await readText(reader, world.documentRef(document))).toBe("");
  expect(voidReports(reader)).toBeGreaterThan(0);
  const reported = voidReports(reader);
  await world.unlinkDocument(bob, document, handoff);
  // Unlinking via the sealed DEK keyring never re-reads history; each void is
  // reported once.
  expect(voidReports(reader)).toBe(reported);

  await world.editDocument(bob, document, "bob\n", reader);
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("bob\n");
  expect(voidReports(fresh)).toBe(reported);
  expect(await readText(liar, world.documentRef(document))).toContain("bob");

  // A second rotation is accepted, and a device installed after it replays
  // across all epochs via the sealed DEK keyring.
  await world.linkDocument(bob, document, handoff);
  await world.unlinkDocument(bob, document, handoff);
  expect(voidReports(reader)).toBe(reported);
  expect(await readText(fresh, world.documentRef(document))).toBe("bob\n");
  const later = await world.newDevice(bob);
  expect(await readText(later, world.documentRef(document))).toBe("bob\n");
  expect(voidReports(later)).toBe(reported);
  expectNoSecurityIncidents(world);
}, 240_000);
