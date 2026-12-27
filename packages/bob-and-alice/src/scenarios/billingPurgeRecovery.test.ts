import { afterEach, expect, test } from "bun:test";
import { purgeOrganizationForTest } from "@tearleads/api/test-runtime";
import { readDocument, readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { documentWrite } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";
import {
  connectDocumentRealtime,
  recoverAndRepublishDocument,
  recoverPersonalOrganization,
} from "./billingPurgeRecovery.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// End-to-end verification of multi-device owner billing-purge recovery (#3588):
// Alice's stale Device 1 and fresh Device 2 (holding Bob's pre-purge edit and
// Device 2's own edit) both recover the purged personal organization into the
// same replacement organization. Because replacement recovery derives fresh
// deterministic folder and document ids using the owner's shared user-key epoch
// secret, both owner devices converge onto the same recreated folder and
// document and merge their full histories with zero peer conflicts.
test("owner multi-device billing-purge recovery converges stale and fresh devices without peer conflicts", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  await world.shareWithUser(alice, folder, bob);

  let staleAlice = alice.devices[0];
  const bobDevice = bob.devices[0];
  if (!staleAlice || !bobDevice) throw new Error("Expected original devices");
  let freshAlice = await world.newDevice(alice, { persistent: true });
  const oldRef = world.documentRef(document);
  expect(await readText(staleAlice, oldRef)).toBe("seed\n");
  expect(await readText(freshAlice, oldRef)).toBe("seed\n");
  expect(await readText(bobDevice, oldRef)).toBe("seed\n");
  const staleDocLocalId =
    await staleAlice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  const freshDocLocalId =
    await freshAlice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  if (!staleDocLocalId || !freshDocLocalId) {
    throw new Error("Expected local doc ids on both owner devices");
  }
  await staleAlice.idle();
  await freshAlice.idle();
  await bobDevice.idle();

  // `staleAlice` goes offline before Bob and `freshAlice` commit pre-purge edits.
  const oldOrgId = staleAlice.organizationId;
  staleAlice = await world.reloadDevice(alice, staleAlice, false);
  await world.editDocument(
    bob,
    document,
    "seed\nbob-before-purge\n",
    bobDevice,
  );
  expect(await readText(freshAlice, oldRef)).toBe("seed\nbob-before-purge\n");
  await world.editDocument(
    alice,
    document,
    "seed\nbob-before-purge\nalice-device-2\n",
    freshAlice,
  );
  await freshAlice.idle();

  expect(await purgeOrganizationForTest(oldOrgId)).toEqual({
    claimed: 1,
    failed: 0,
    purged: 1,
  });

  // Stale Device 1 recovers first and republishes the seed under fresh derived ids.
  const { ownerDevice, recovered, recoveredDocument, recoveredFolder } =
    await recoverAndRepublishDocument({
      document,
      expectedSeedText: "seed\n",
      folder,
      oldOrgId,
      owner: alice,
      staleDocLocalId,
      staleOwner: staleAlice,
      world,
    });
  staleAlice = ownerDevice;

  // Fresh Device 2 also recovers the purged organization and adopts the exact
  // same replacement folder and document ids, publishing Bob's pre-purge op
  // and Device 2's edit with zero peer-ownership conflicts.
  const freshRecovered = await recoverPersonalOrganization(
    freshAlice,
    oldOrgId,
    { expectBillingRequired: false },
  );
  expect(freshRecovered.organizationId).toBe(recovered.organizationId);
  freshAlice = await world.reloadDevice(alice, freshAlice);
  const freshTree = await freshAlice.tree();
  await freshTree.refresh();
  freshTree.requestSync();
  await freshAlice.idle();

  const activeFreshDocLocalId =
    (await freshAlice.sdk.documents.findLocalIdByDocumentId(
      recoveredDocument.documentId,
    )) ?? freshDocLocalId;
  const freshDocStore = freshAlice.sdk.documents.open({
    containerId: recoveredFolder.id,
    localId: activeFreshDocLocalId,
  });
  await freshDocStore.ensureInitialized();
  await freshDocStore.requestRemoteSyncAndWait(new AbortController().signal);
  await freshAlice.idle();
  await until(
    async () =>
      freshDocStore.getSnapshot().documentId === recoveredDocument.documentId &&
      !(
        await freshAlice.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.localId === activeFreshDocLocalId),
    "fresh owner device to adopt replacement document and merge its history",
  );

  const recoveredRef = world.documentRef(recoveredDocument);
  const expected = "seed\nbob-before-purge\nalice-device-2\n";
  expect(freshDocStore.getSnapshot().text).toBe(expected);
  expect(await readText(staleAlice, recoveredRef)).toBe(expected);

  const freshInReplacement = await world.newDevice(alice);
  freshInReplacement.enterOrganization(recovered.organizationId);
  expect(await readText(freshInReplacement, recoveredRef)).toBe(expected);
  expectNoSecurityIncidents(world);
}, 300_000);

// Re-invited non-owner members receive recreated folders as fresh shares
// (#3588): Bob still holds his archived pre-purge folder and document in SQLite
// with his pre-purge edit. Because replacement recovery derived fresh folder
// and document ids, Bob hydrates the re-shared folder cleanly with zero SQLite
// collisions and zero CRDT rebind, keeps his archived pre-purge copy intact,
// and writes immediately with 200 OK.
test("re-invited member receives recreated folder as a fresh share without SQLite collision or CRDT rebind", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  await world.shareWithUser(alice, folder, bob);

  let staleAlice = alice.devices[0];
  const bobDevice = bob.devices[0];
  if (!staleAlice || !bobDevice) throw new Error("Expected original devices");
  const oldRef = world.documentRef(document);
  expect(await readText(staleAlice, oldRef)).toBe("seed\n");
  expect(await readText(bobDevice, oldRef)).toBe("seed\n");
  const staleDocLocalId =
    await staleAlice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  const bobArchivedLocalId =
    await bobDevice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  if (!staleDocLocalId || !bobArchivedLocalId) {
    throw new Error("Expected local doc ids on Alice and Bob");
  }
  await staleAlice.idle();
  await bobDevice.idle();

  const oldOrgId = staleAlice.organizationId;
  staleAlice = await world.reloadDevice(alice, staleAlice, false);
  await world.editDocument(
    bob,
    document,
    "seed\nbob-before-purge\n",
    bobDevice,
  );
  await bobDevice.idle();

  expect(await purgeOrganizationForTest(oldOrgId)).toEqual({
    claimed: 1,
    failed: 0,
    purged: 1,
  });

  const { ownerDevice, recovered, recoveredDocument, recoveredFolder } =
    await recoverAndRepublishDocument({
      document,
      expectedSeedText: "seed\n",
      folder,
      oldOrgId,
      owner: alice,
      staleDocLocalId,
      staleOwner: staleAlice,
      world,
    });
  staleAlice = ownerDevice;

  await world.addToOrganization(alice, bob, staleAlice);
  await world.shareWithUser(alice, recoveredFolder, bob, staleAlice);
  await bobDevice.holdFolder(recoveredFolder.id);

  const recoveredRef = world.documentRef(recoveredDocument);
  const bobBefore = bobDevice.transport.history.length;
  const bobStore = await readDocument(bobDevice, recoveredRef);
  if (!bobStore) throw bobDevice.failure("cannot open re-shared document");
  // Bob receives the recreated folder as a fresh share (no pre-purge rebind).
  expect(bobStore.getSnapshot().text).toBe("seed\n");

  // Bob's archived pre-purge local copy stays intact under its old id.
  const bobArchivedStore = bobDevice.sdk.documents.open(
    { containerId: folder.id, localId: bobArchivedLocalId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  await bobArchivedStore.ensureInitialized();
  expect(bobArchivedStore.getSnapshot().text).toBe("seed\nbob-before-purge\n");

  await bobStore.setText("seed\nbob-after-recovery\n");
  await until(
    async () =>
      !(
        await bobDevice.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.remoteId === recoveredDocument.documentId),
    "Bob's post-recovery edit on fresh share to settle",
  );
  await bobDevice.idle();

  const bobWrites = bobDevice.transport.history
    .slice(bobBefore)
    .filter(documentWrite(recoveredDocument.documentId))
    .map(({ status, errorCode }) => ({ status, errorCode }));
  expect(bobWrites).not.toContainEqual(
    expect.objectContaining({ errorCode: "document_sync_peer_owned" }),
  );
  expect(bobWrites).not.toContainEqual(
    expect.objectContaining({
      errorCode: "document_sync_dependency_uncommitted",
    }),
  );
  expect(bobWrites.at(-1)).toEqual({ status: 200, errorCode: undefined });

  const expected = "seed\nbob-after-recovery\n";
  expect(bobStore.getSnapshot().text).toBe(expected);
  expect(await readText(staleAlice, recoveredRef)).toBe(expected);

  const freshInReplacement = await world.newDevice(alice);
  freshInReplacement.enterOrganization(recovered.organizationId);
  expect(await readText(freshInReplacement, recoveredRef)).toBe(expected);
  expectNoSecurityIncidents(world);
}, 300_000);

// Eliminates Exception 5 ("A peer a stale recreation lost") from
// `docs/limits-hard.md` (#3588): Bob commits an edit that Carol pulls while
// Alice's stale device is offline, and Bob's device is permanently lost. After
// purge and stale recreation, Carol receives the re-shared folder as a fresh
// share. Her edits land immediately with 200 OK (never parked behind Bob's
// lost peer, no `allowPeerRestore` toggle needed), live realtime sync works
// immediately in both directions, and all devices converge cleanly.
test("re-invited member holding an offline member's lost pre-purge edit is never parked", async () => {
  world = await World.create();
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  await world.shareWithUser(alice, folder, bob);
  await world.shareWithUser(alice, folder, carol);

  let staleAlice = alice.devices[0];
  const bobDevice = bob.devices[0];
  const carolDevice = carol.devices[0];
  if (!staleAlice || !bobDevice || !carolDevice) {
    throw new Error("Expected original devices");
  }
  const oldRef = world.documentRef(document);
  expect(await readText(staleAlice, oldRef)).toBe("seed\n");
  expect(await readText(bobDevice, oldRef)).toBe("seed\n");
  expect(await readText(carolDevice, oldRef)).toBe("seed\n");
  const staleDocLocalId =
    await staleAlice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  if (!staleDocLocalId) throw new Error("Expected staleAlice's local doc id");
  await staleAlice.idle();
  await bobDevice.idle();
  await carolDevice.idle();

  // `staleAlice` goes offline; Bob commits a pre-purge edit that Carol pulls,
  // then Bob's device goes permanently offline.
  const oldOrgId = staleAlice.organizationId;
  staleAlice = await world.reloadDevice(alice, staleAlice, false);
  await world.editDocument(bob, document, "seed\nbob-lost\n", bobDevice);
  expect(await readText(carolDevice, oldRef)).toBe("seed\nbob-lost\n");
  await carolDevice.idle();
  bobDevice.setOnline(false);

  expect(await purgeOrganizationForTest(oldOrgId)).toEqual({
    claimed: 1,
    failed: 0,
    purged: 1,
  });

  const {
    ownerDevice,
    recovered,
    recoveredDocStore,
    recoveredDocument,
    recoveredFolder,
  } = await recoverAndRepublishDocument({
    document,
    expectedSeedText: "seed\n",
    folder,
    oldOrgId,
    owner: alice,
    staleDocLocalId,
    staleOwner: staleAlice,
    world,
  });
  staleAlice = ownerDevice;

  // Re-invite Carol only (Bob's device is permanently gone).
  await world.addToOrganization(alice, carol, staleAlice);
  await world.shareWithUser(alice, recoveredFolder, carol, staleAlice);
  await carolDevice.holdFolder(recoveredFolder.id);

  const recoveredRef = world.documentRef(recoveredDocument);
  const carolStore = await readDocument(carolDevice, recoveredRef);
  if (!carolStore) {
    throw carolDevice.failure("cannot open document after re-share");
  }
  expect(carolStore.getSnapshot().text).toBe("seed\n");

  const carolSocket = await connectDocumentRealtime({
    device: carolDevice,
    folderId: recoveredFolder.id,
    store: carolStore,
  });
  const aliceSocket = await connectDocumentRealtime({
    device: staleAlice,
    folderId: recoveredFolder.id,
    store: recoveredDocStore,
  });
  try {
    // Carol writes immediately without parking or waiting on Bob or Alice.
    await carolStore.setText("seed\ncarol-after\n");
    await until(
      async () =>
        !(
          await carolDevice.sdk.containerContents
            .documentQueries()
            .listPendingWrites()
        ).some((item) => item.remoteId === recoveredDocument.documentId),
      "Carol's write on fresh share to settle immediately without parking",
    );

    // Alice also writes live; both devices converge over realtime.
    await until(
      async () => recoveredDocStore.getSnapshot().text.includes("carol-after"),
      "Alice to receive Carol's edit",
    );
    await recoveredDocStore.setText("seed\ncarol-after\nalice-live\n");
    await until(
      async () =>
        !(
          await staleAlice.sdk.containerContents
            .documentQueries()
            .listPendingWrites()
        ).some((item) => item.remoteId === recoveredDocument.documentId),
      "Alice's live edit to settle",
    );
    await until(
      async () => carolStore.getSnapshot().text.includes("alice-live"),
      "Carol to receive Alice's live edit",
    );
    await carolDevice.idle();
    await staleAlice.idle();

    const expected = "seed\ncarol-after\nalice-live\n";
    expect(carolStore.getSnapshot().text).toBe(expected);
    expect(recoveredDocStore.getSnapshot().text).toBe(expected);

    const freshInReplacement = await world.newDevice(alice);
    freshInReplacement.enterOrganization(recovered.organizationId);
    expect(await readText(freshInReplacement, recoveredRef)).toBe(expected);
    expectNoSecurityIncidents(world);
  } finally {
    carolSocket.close();
    aliceSocket.close();
  }
}, 300_000);
