import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";
import {
  corruptNewestUpdate,
  tamperNewestManifest,
} from "../harness/tampering";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Each scenario changes a row below the API, the way a compromised database
// or a broken migration would, then repairs it. A device that already holds
// the row's content keeps working; a fresh install records a typed incident
// and shows nothing of the document instead of the damaged state, and
// converges without a restart once the row is put back. The incident stays
// on its ledger.

test("a fresh install refuses a corrupted update and converges once it is repaired", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  await world.editDocument(alice, document, "seed\nsecond\n");
  expect(await readText(bobDevice, ref)).toBe("seed\nsecond\n");
  const repair = await corruptNewestUpdate(document.documentId);

  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, ref)).toBe("");
  expect(incidentCodes(fresh)).toContain("invalid_shape document.sync");
  await world.editDocument(alice, document, "seed\nsecond\nthird\n");
  expect(await readText(bobDevice, ref)).toBe("seed\nsecond\nthird\n");
  await world.editDocument(bob, document, "seed\nsecond\nthird\nbob\n");
  expect(await readText(aliceDevice, ref)).toBe("seed\nsecond\nthird\nbob\n");
  expect(await readText(fresh, ref)).toBe("");

  await repair();
  expect(await readText(fresh, ref)).toBe("seed\nsecond\nthird\nbob\n");
  expect(incidentCodes(fresh)).toContain("invalid_shape document.sync");
  expect(incidentCodes(aliceDevice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);

test("a fresh install refuses a tampered access manifest and converges once it is repaired", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  const repair = await tamperNewestManifest(folder.id);

  await world.editDocument(alice, document, "seed\nwhile tampered\n");
  expect(await readText(bobDevice, ref)).toBe("seed\nwhile tampered\n");
  await world.editDocument(bob, document, "seed\nwhile tampered\nbob\n");
  expect(await readText(aliceDevice, ref)).toBe("seed\nwhile tampered\nbob\n");
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, ref)).toBeNull();
  expect(incidentCodes(fresh)).toContain(
    "hash_mismatch container.destination.verify",
  );

  await repair();
  expect(await readText(fresh, ref)).toBe("seed\nwhile tampered\nbob\n");
  expect(incidentCodes(fresh)).toContain(
    "hash_mismatch container.destination.verify",
  );
  expect(incidentCodes(aliceDevice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 120_000);
