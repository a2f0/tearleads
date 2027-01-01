import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import type { DocumentStore } from "@tearleads/client-sdk";
import {
  exportDeviceBackup,
  heldDocumentSummary,
  restoreDeviceBackup,
} from "../harness/deviceLifecycle";
import { sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** What `device` gets for purging the document, or null when refused. */
async function purge(device: Device, documentId: string) {
  const note = await heldDocumentSummary(device, documentId);
  return device.sdk.containerContents.documentLinks().purgeDocument({ note });
}

/** Lets the store sync once; a refusal is what some of these tests expect. */
async function trySync(store: DocumentStore): Promise<void> {
  await store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
}

function localIdOf(device: Device, documentId: string) {
  return device.sdk.documents.findLocalIdByDocumentId(documentId);
}

async function preservedLocalIdOf(
  device: Device,
  documentId: string,
  expected: string,
): Promise<string> {
  const localId = await localIdOf(device, documentId);
  if (!localId) throw device.failure(expected);
  return localId;
}

function untilWiped(
  device: Device,
  documentId: string,
  label: string,
): Promise<void> {
  return until(
    async () => (await localIdOf(device, documentId)) === null,
    label,
  );
}

function untilRemotelyPurged(
  device: Device,
  localId: string,
  label: string,
): Promise<void> {
  const queries = device.sdk.containerContents.documentQueries();
  return until(
    async () =>
      (await queries.loadDocumentSyncState(localId))?.refusalCode ===
      "remotely_purged",
    label,
  );
}

test("a compromised write collaborator cannot purge shared documents, while an admin purge preserves offline edits in Recovery", async () => {
  world = await World.create();
  const {
    alice,
    folder,
    document: cleanDoc,
    aliceDevice,
    bobDevice,
  } = await sharedFolder(world);
  const dirtyDoc = await world.createDocument(alice, folder, "dirty seed\n");
  const cleanRef = world.documentRef(cleanDoc);
  const dirtyRef = world.documentRef(dirtyDoc);
  expect(await readText(bobDevice, dirtyRef)).toBe("dirty seed\n");

  // Alice has a second honest device (phone) that holds both documents.
  const alicePhone = await world.newDevice(alice);
  const phoneClean = await readDocument(alicePhone, cleanRef);
  const phoneDirty = await readDocument(alicePhone, dirtyRef);
  if (!phoneClean || !phoneDirty) {
    throw alicePhone.failure("cannot open shared documents on phone");
  }
  expect(phoneClean.getSnapshot().text).toBe("seed\n");
  expect(phoneDirty.getSnapshot().text).toBe("dirty seed\n");

  // Compromised write collaborator Bob tries to permanently purge both live
  // shared documents: both the API and crypto proof verifier require `admin`.
  for (const target of [cleanDoc, dirtyDoc]) {
    expect(await purge(bobDevice, target.documentId)).toBeNull();
  }
  await bobDevice.idle();

  // Neither document was purged: Alice's laptop and Bob still read and sync both.
  expect(await readText(aliceDevice, cleanRef)).toBe("seed\n");
  expect(await readText(aliceDevice, dirtyRef)).toBe("dirty seed\n");
  expect(await readText(bobDevice, cleanRef)).toBe("seed\n");

  // Now take Alice's phone offline and record an unsynced edit on `dirtyDoc`.
  alicePhone.setOnline(false);
  phoneClean.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  phoneDirty.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  await phoneDirty.setText("dirty seed\noffline work\n");

  // Container admin Alice CAN purge both documents legitimately.
  for (const target of [cleanDoc, dirtyDoc]) {
    expect(await purge(aliceDevice, target.documentId)).not.toBeNull();
  }
  await aliceDevice.idle();

  // Alice's offline phone comes back online: its clean copy auto-wipes from the
  // admin-signed purge proof, while its dirty copy detaches read-only into Recovery.
  alicePhone.setOnline(true);
  phoneClean.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  phoneDirty.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  await trySync(phoneClean);
  await trySync(phoneDirty);
  await alicePhone.idle();

  await untilWiped(
    alicePhone,
    cleanDoc.documentId,
    "Alice's phone clean copy to auto-wipe after admin purge",
  );
  const preservedLocalId = await preservedLocalIdOf(
    alicePhone,
    dirtyDoc.documentId,
    "expected dirty offline document to survive",
  );
  await untilRemotelyPurged(
    alicePhone,
    preservedLocalId,
    "dirty copy to detach read-only as remotely_purged",
  );
  expect(phoneDirty.getSnapshot().canWrite).toBe(false);
  expect(phoneDirty.getSnapshot().text).toBe("dirty seed\noffline work\n");
  expectNoSecurityIncidents(world);
}, 180_000);

test("restoring a pre-purge backup preserves purged documents read-only in Recovery on both fresh and purge-pinned devices while live documents keep syncing", async () => {
  world = await World.create();
  const { alice, folder, document, aliceDevice } = await sharedFolder(world, {
    persistentAlice: true,
  });
  const liveDoc = await world.createDocument(alice, folder, "living doc\n");
  const liveRef = world.documentRef(liveDoc);
  await world.editDocument(alice, document, "seed\nimportant backup copy\n");
  expect(await readText(aliceDevice, liveRef)).toBe("living doc\n");

  // Before the purge, Alice exports an encrypted `.tbu` local backup.
  const backupBytes = await exportDeviceBackup(aliceDevice, "backup-pass");

  // Admin Alice purges `document` (pinning `document_purge_checkpoints` on her
  // laptop) and edits `liveDoc` forward.
  expect(await purge(aliceDevice, document.documentId)).not.toBeNull();
  await aliceDevice.idle();
  await untilWiped(
    aliceDevice,
    document.documentId,
    "Alice's laptop to wipe after admin purge",
  );
  await world.editDocument(alice, liveDoc, "living doc\npost-backup edit\n");

  // Case 1: restoring the pre-purge backup onto a fresh online install preserves
  // the purged backup copy read-only in Recovery instead of re-wiping it, while
  // living documents sync normally.
  const freshOnline = await world.newDevice(alice, { persistent: true });
  await restoreDeviceBackup(freshOnline, backupBytes, "backup-pass");
  const reloadedFresh = await world.reloadDevice(alice, freshOnline, true);
  const freshPurgedLocalId = await preservedLocalIdOf(
    reloadedFresh,
    document.documentId,
    "expected restored backup document to exist before sync",
  );
  const freshStore = reloadedFresh.sdk.documents.open({
    containerId: folder.id,
    localId: freshPurgedLocalId,
  });
  await until(
    () => freshStore.getSnapshot().ready,
    "fresh restored store to load backup text",
  );
  await trySync(freshStore);
  await reloadedFresh.idle();

  await untilRemotelyPurged(
    reloadedFresh,
    freshPurgedLocalId,
    "fresh online restore to detach purged backup copy into Recovery",
  );
  expect(freshStore.getSnapshot().canWrite).toBe(false);
  expect(freshStore.getSnapshot().text).toBe("seed\nimportant backup copy\n");
  const freshSummary = await reloadedFresh.sdk.containerContents
    .documentQueries()
    .loadDocumentSummary(freshPurgedLocalId);
  expect(freshSummary?.containerId).toBeNull();
  expect(await readText(reloadedFresh, liveRef)).toBe(
    "living doc\npost-backup edit\n",
  );

  // Case 2: restoring onto Alice's laptop (which retained its immutable
  // `document_purge_checkpoints` row) immediately reconciles the purged backup
  // copy into read-only Recovery instead of leaving it writable with dead sync.
  await restoreDeviceBackup(aliceDevice, backupBytes, "backup-pass");
  const reloadedLaptop = await world.reloadDevice(alice, aliceDevice, true);
  const laptopPurgedLocalId = await preservedLocalIdOf(
    reloadedLaptop,
    document.documentId,
    "expected restored purged document to survive in Recovery",
  );
  const laptopQueries = reloadedLaptop.sdk.containerContents.documentQueries();
  const laptopSyncState =
    await laptopQueries.loadDocumentSyncState(laptopPurgedLocalId);
  expect(laptopSyncState?.refusalCode).toBe("remotely_purged");
  const laptopSummary =
    await laptopQueries.loadDocumentSummary(laptopPurgedLocalId);
  expect(laptopSummary?.containerId).toBeNull();

  const restoredStore = reloadedLaptop.sdk.documents.open({
    containerId: null,
    localId: laptopPurgedLocalId,
  });
  await until(
    () => restoredStore.getSnapshot().ready,
    "restored document store to load Recovery backup text",
  );
  expect(restoredStore.getSnapshot().canWrite).toBe(false);
  expect(restoredStore.getSnapshot().text).toBe(
    "seed\nimportant backup copy\n",
  );
  expect(await readText(reloadedLaptop, liveRef)).toBe(
    "living doc\npost-backup edit\n",
  );

  // Rescuing the preserved Recovery text into a brand-new document converges.
  const rescued = await world.createDocument(
    alice,
    folder,
    `${restoredStore.getSnapshot().text}rescued\n`,
  );
  expect(await readText(reloadedFresh, world.documentRef(rescued))).toBe(
    "seed\nimportant backup copy\nrescued\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
