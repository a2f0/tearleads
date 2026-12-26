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
// refused with `409 blob_bytes_missing` and records that refusal on the
// document without starving healthy sibling attachments or text sync.
test("gap (#3625): lost attachment bytes return 409 blob_bytes_missing while text and new attachments still sync", async () => {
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
  // Upload a healthy sibling attachment after the outage to verify missing
  // bytes on `notes.txt` do not starve hydration of healthy siblings.
  await attachAndBind(
    aliceDevice,
    store,
    document.documentId,
    "healthy.txt",
    "healthy sibling bytes",
  );
  await aliceDevice.idle();
  await bobDevice.idle();
  expect(
    await readAttachmentText(bobDevice, world, document, "notes.txt"),
  ).toBe("attachment bytes");

  const fresh = await world.newDevice(bob);
  expect(await readAttachmentText(fresh, world, document, "healthy.txt")).toBe(
    "healthy sibling bytes",
  );
  await expect(
    readAttachmentText(fresh, world, document, "notes.txt", 3_000),
  ).rejects.toThrow("attachment notes.txt to hydrate");
  const missingBytesRequests = () =>
    fresh.transport.history.filter(
      ({ errorCode, path, status }) =>
        path.startsWith("/blobs/") &&
        path.endsWith("/bytes") &&
        status === 409 &&
        errorCode === "blob_bytes_missing",
    );
  expect(missingBytesRequests().length).toBe(1);

  const freshLocalId = await fresh.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  expect(freshLocalId).not.toBeNull();
  const freshQueries = fresh.sdk.containerContents.documentQueries();
  const syncStateBeforeEdit = await freshQueries.loadDocumentSyncState(
    freshLocalId ?? "",
  );
  expect(syncStateBeforeEdit?.refusalCode).toBe("blob_bytes_missing");

  await world.editDocument(alice, document, "seed\nafter blob loss\nmore\n");
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nafter blob loss\nmore\n",
  );
  const syncStateAfterEdit = await freshQueries.loadDocumentSyncState(
    freshLocalId ?? "",
  );
  expect(syncStateAfterEdit?.refusalCode).toBe("blob_bytes_missing");
  expect(missingBytesRequests().length).toBe(1);
  expectNoSecurityIncidents(world);
}, 120_000);
