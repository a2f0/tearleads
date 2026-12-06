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

// Gap (#3625): `POST /documents/{id}/purge` requires only `write` access and
// single-container cardinality — it does not enforce Trash ancestry, `admin`
// authority, or a retention window server-side. A compromised `write`
// collaborator can permanently purge live shared documents, issuing valid
// signed purge proofs that make every clean honest device auto-wipe its own
// local copy on sync. Only a copy holding unsynced offline edits survives in
// read-only Recovery (`remotely_purged`).
test("gap (#3625): a compromised write collaborator can purge live shared documents and auto-wipe clean honest devices", async () => {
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

  // Alice has a second honest device (phone) that holds both documents, then
  // goes offline and makes an unsynced edit to `dirtyDoc` only.
  const alicePhone = await world.newDevice(alice);
  const phoneClean = await readDocument(alicePhone, cleanRef);
  const phoneDirty = await readDocument(alicePhone, dirtyRef);
  if (!phoneClean || !phoneDirty) {
    throw alicePhone.failure("cannot open shared documents on phone");
  }
  expect(phoneClean.getSnapshot().text).toBe("seed\n");
  expect(phoneDirty.getSnapshot().text).toBe("dirty seed\n");

  alicePhone.setOnline(false);
  phoneClean.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  phoneDirty.updateRuntime(alicePhone.sdk.documents.workflowRuntime(folder.id));
  await phoneDirty.setText("dirty seed\noffline work\n");

  // Compromised write collaborator Bob purges both live documents directly
  // without moving either to Trash.
  for (const target of [cleanDoc, dirtyDoc]) {
    const note = await heldDocumentSummary(bobDevice, target.documentId);
    expect(
      await bobDevice.sdk.containerContents
        .documentLinks()
        .purgeDocument({ note }),
    ).not.toBeNull();
  }
  await bobDevice.idle();

  // Alice's online laptop syncs, verifies Bob's valid signed purge proof, and
  // automatically wipes both clean local copies (an in-flight sync rejects
  // once the purge tears down the store).
  const laptopClean = await readDocument(aliceDevice, cleanRef);
  const laptopDirty = await readDocument(aliceDevice, dirtyRef);
  await laptopClean
    ?.requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await laptopDirty
    ?.requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await aliceDevice.idle();
  await until(
    async () =>
      (await aliceDevice.sdk.documents.findLocalIdByDocumentId(
        cleanDoc.documentId,
      )) === null &&
      (await aliceDevice.sdk.documents.findLocalIdByDocumentId(
        dirtyDoc.documentId,
      )) === null,
    "Alice's clean laptop copies to auto-wipe from signed purge proofs",
  );

  // Alice's offline phone comes back online: its clean copy auto-wipes too,
  // while its dirty copy detaches read-only into Recovery (`remotely_purged`).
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
    "Alice's phone clean copy to auto-wipe",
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

// Gap (#3625): recovering from a pre-ransomware `.tbu` local backup after a
// signed mass purge has two hazards:
// 1. Restoring onto a fresh online install lets the server's valid signed
//    purge proof immediately wipe the restored document again on sync.
// 2. Restoring onto a device that already observed the purge keeps its
//    immutable `document_purge_checkpoints` row: the restored document stays
//    readable locally, but sync silently returns early without marking the
//    restored row `remotely_purged`, so the user must copy it into a new
//    document manually.
test("gap (#3625): restoring a pre-ransomware backup online re-wipes a fresh device and freezes sync on a device holding purge pins", async () => {
  world = await World.create();
  const { alice, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  await world.editDocument(alice, document, "seed\nimportant backup copy\n");
  expect(await readText(bobDevice, ref)).toBe("seed\nimportant backup copy\n");

  // Before the attack, Alice exports an encrypted `.tbu` local backup.
  const backupBytes = await exportDeviceBackup(aliceDevice, "backup-pass");

  // Compromised Bob purges the live document.
  const bobNote = await heldDocumentSummary(bobDevice, document.documentId);
  expect(
    await bobDevice.sdk.containerContents
      .documentLinks()
      .purgeDocument({ note: bobNote }),
  ).not.toBeNull();
  await bobDevice.idle();

  // Alice's laptop observes the signed purge, pinning `document_purge_checkpoints`
  // and wiping its local copy.
  const laptopDoc = await readDocument(aliceDevice, ref);
  await laptopDoc
    ?.requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await aliceDevice.idle();
  await until(
    async () =>
      (await aliceDevice.sdk.documents.findLocalIdByDocumentId(
        document.documentId,
      )) === null,
    "Alice's laptop to wipe after observing Bob's signed purge",
  );

  // Hazard 1: restoring the pre-ransomware backup onto a fresh online install
  // re-wipes the restored document as soon as it syncs.
  const freshOnline = await world.newDevice(alice);
  await restoreDeviceBackup(freshOnline, backupBytes, "backup-pass");
  const reloadedFresh = await world.reloadDevice(alice, freshOnline, true);
  const freshStore = await readDocument(reloadedFresh, ref);
  await freshStore
    ?.requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await reloadedFresh.idle();
  await until(
    async () =>
      (await reloadedFresh.sdk.documents.findLocalIdByDocumentId(
        document.documentId,
      )) === null,
    "fresh online restore to be re-wiped by the server's signed purge proof",
  );

  // Hazard 2: restoring onto Alice's laptop (which kept the immutable purge
  // pin) preserves the local text, stops sync silently without setting
  // `remotely_purged`, and requires copying into a brand-new document.
  await restoreDeviceBackup(aliceDevice, backupBytes, "backup-pass");
  const reloadedLaptop = await world.reloadDevice(alice, aliceDevice, true);
  const localId = await reloadedLaptop.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  if (!localId) {
    throw reloadedLaptop.failure(
      "expected restored document to survive locally",
    );
  }
  const restoredStore = reloadedLaptop.sdk.documents.open({
    containerId: folder.id,
    localId,
  });
  await until(
    () => restoredStore.getSnapshot().ready,
    "restored document store to load local backup text",
  );
  expect(restoredStore.getSnapshot().text).toBe(
    "seed\nimportant backup copy\n",
  );
  await restoredStore.setText("seed\nimportant backup copy\nlocal edit\n");
  await restoredStore
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await reloadedLaptop.idle();

  // The document was NOT wiped, its refusalCode is still null, and a clean
  // copy written into a new document is what actually syncs back to the fleet.
  expect(
    await reloadedLaptop.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    ),
  ).toBe(localId);
  const syncState = await reloadedLaptop.sdk.containerContents
    .documentQueries()
    .loadDocumentSyncState(localId);
  expect(syncState?.refusalCode ?? null).toBeNull();
  const rescued = await world.createDocument(
    alice,
    folder,
    restoredStore.getSnapshot().text,
  );
  expect(await readText(reloadedFresh, world.documentRef(rescued))).toBe(
    "seed\nimportant backup copy\nlocal edit\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
