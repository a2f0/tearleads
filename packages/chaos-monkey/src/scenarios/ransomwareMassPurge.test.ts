import { afterEach, expect, test } from "bun:test";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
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
    const note = await heldDocumentSummary(bobDevice, target.documentId);
    expect(
      await bobDevice.sdk.containerContents
        .documentLinks()
        .purgeDocument({ note }),
    ).toBeNull();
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
    const note = await heldDocumentSummary(aliceDevice, target.documentId);
    expect(
      await aliceDevice.sdk.containerContents
        .documentLinks()
        .purgeDocument({ note }),
    ).not.toBeNull();
  }
  await aliceDevice.idle();

  // Alice's offline phone comes back online: its clean copy auto-wipes from the
  // admin-signed purge proof, while its dirty copy detaches read-only into Recovery.
  alicePhone.setOnline(true);
  phoneClean.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  phoneDirty.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  await phoneClean
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await phoneDirty
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await alicePhone.idle();

  await until(
    async () =>
      (await alicePhone.sdk.documents.findLocalIdByDocumentId(
        cleanDoc.documentId,
      )) === null,
    "Alice's phone clean copy to auto-wipe after admin purge",
  );
  const preservedLocalId =
    await alicePhone.sdk.documents.findLocalIdByDocumentId(dirtyDoc.documentId);
  if (!preservedLocalId) {
    throw alicePhone.failure("expected dirty offline document to survive");
  }
  const phoneQueries = alicePhone.sdk.containerContents.documentQueries();
  await until(
    async () =>
      (await phoneQueries.loadDocumentSyncState(preservedLocalId))
        ?.refusalCode === "remotely_purged",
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
  const aliceNote = await heldDocumentSummary(aliceDevice, document.documentId);
  expect(
    await aliceDevice.sdk.containerContents
      .documentLinks()
      .purgeDocument({ note: aliceNote }),
  ).not.toBeNull();
  await aliceDevice.idle();
  await until(
    async () =>
      (await aliceDevice.sdk.documents.findLocalIdByDocumentId(
        document.documentId,
      )) === null,
    "Alice's laptop to wipe after admin purge",
  );
  await world.editDocument(alice, liveDoc, "living doc\npost-backup edit\n");

  // Case 1: restoring the pre-purge backup onto a fresh online install preserves
  // the purged backup copy read-only in Recovery instead of re-wiping it, while
  // living documents sync normally.
  const freshOnline = await world.newDevice(alice, { persistent: true });
  await restoreDeviceBackup(freshOnline, backupBytes, "backup-pass");
  const reloadedFresh = await world.reloadDevice(alice, freshOnline, true);
  const freshPurgedLocalId =
    await reloadedFresh.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
  if (!freshPurgedLocalId) {
    throw reloadedFresh.failure(
      "expected restored backup document to exist before sync",
    );
  }
  const freshStore = reloadedFresh.sdk.documents.open({
    containerId: folder.id,
    localId: freshPurgedLocalId,
  });
  await until(
    () => freshStore.getSnapshot().ready,
    "fresh restored store to load backup text",
  );
  await freshStore
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await reloadedFresh.idle();

  const freshQueries = reloadedFresh.sdk.containerContents.documentQueries();
  await until(
    async () =>
      (await freshQueries.loadDocumentSyncState(freshPurgedLocalId))
        ?.refusalCode === "remotely_purged",
    "fresh online restore to detach purged backup copy into Recovery",
  );
  expect(freshStore.getSnapshot().canWrite).toBe(false);
  expect(freshStore.getSnapshot().text).toBe("seed\nimportant backup copy\n");
  const freshSummary =
    await freshQueries.loadDocumentSummary(freshPurgedLocalId);
  expect(freshSummary?.containerId).toBeNull();
  expect(await readText(reloadedFresh, liveRef)).toBe(
    "living doc\npost-backup edit\n",
  );

  // Case 2: restoring onto Alice's laptop (which retained its immutable
  // `document_purge_checkpoints` row) immediately reconciles the purged backup
  // copy into read-only Recovery instead of leaving it writable with dead sync.
  await restoreDeviceBackup(aliceDevice, backupBytes, "backup-pass");
  const reloadedLaptop = await world.reloadDevice(alice, aliceDevice, true);
  const laptopPurgedLocalId =
    await reloadedLaptop.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
  if (!laptopPurgedLocalId) {
    throw reloadedLaptop.failure(
      "expected restored purged document to survive in Recovery",
    );
  }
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
