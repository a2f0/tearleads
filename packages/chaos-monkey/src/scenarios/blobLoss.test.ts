import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  readAttachmentText,
} from "@tearleads/bob-and-alice/harness/attachments";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { sharedFolder } from "../harness/sharedFolder";
import { loseEveryBlobWithRepair } from "../harness/storageLoss";
import type { Repair } from "../harness/tampering";

let world: World | null = null;
let repairBlobs: Repair | null = null;
afterEach(async () => {
  world?.dispose();
  world = null;
  if (repairBlobs) {
    const restore = repairBlobs;
    repairBlobs = null;
    await restore();
  }
});

// Gap (#3625): attachment bytes live in the blob store, apart from the rows
// that bind them. When the store loses them, every device that downloaded an
// attachment keeps its copy, but none sends it again: a fresh install is
// refused with `409 Blob bytes not found` and never shows the attachment,
// while the document's text keeps syncing.
test("gap (#3625): lost attachment bytes stay lost though devices still hold them", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const store = await readDocument(aliceDevice, world.documentRef(document));
  if (!store) throw aliceDevice.failure("cannot open the document");
  await attachAndBind(
    aliceDevice,
    store,
    document.documentId,
    "notes.txt",
    "attachment bytes",
  );
  expect(
    await readAttachmentText(bobDevice, world, document, "notes.txt"),
  ).toBe("attachment bytes");

  const lost = await loseEveryBlobWithRepair();
  repairBlobs = lost.repair;
  expect(lost.count).toBeGreaterThan(0);
  // Both devices that hold the bytes sync after the loss, so either could
  // send them again before the fresh install asks.
  await world.editDocument(alice, document, "seed\nafter blob loss\n");
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter blob loss\n",
  );
  await aliceDevice.idle();
  await bobDevice.idle();
  expect(
    await readAttachmentText(bobDevice, world, document, "notes.txt"),
  ).toBe("attachment bytes");
  const fresh = await world.newDevice(bob);
  await expect(
    readAttachmentText(fresh, world, document, "notes.txt", 3_000),
  ).rejects.toThrow("attachment notes.txt to hydrate");
  expect(
    fresh.transport.history.some(
      ({ path, status, responseBody }) =>
        path.startsWith("/blobs/") &&
        path.endsWith("/bytes") &&
        status === 409 &&
        JSON.stringify(responseBody ?? null).includes("Blob bytes not found"),
    ),
  ).toBe(true);

  await world.editDocument(alice, document, "seed\nafter blob loss\nmore\n");
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nafter blob loss\nmore\n",
  );
  expectNoSecurityIncidents(world);
}, 120_000);
