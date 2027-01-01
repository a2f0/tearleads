import { expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { documentWrite } from "../../harness/transport";
import { until } from "../../harness/until";
import { useScenarioWorld } from "../scenarioSetup.testUtils";
import {
  adoptAndSyncFreshOwnerDevice,
  connectDocumentRealtime,
  expectFreshDeviceInReplacementReads,
  purgeAndAssertSingleOrg,
  recoverAndRepublishDocument,
  reinviteAndOpenRecoveredDocument,
  requireLocalDocumentId,
  setupPersistentSharedDocument,
  waitForDocumentPendingWritesToSettle,
} from "./billingPurgeRecovery.testUtils";

const scenario = useScenarioWorld();

// End-to-end verification of multi-device owner billing-purge recovery (#3588):
// Alice's stale Device 1 and fresh Device 2 (holding Bob's pre-purge edit and
// Device 2's own edit) both recover the purged personal organization into the
// same replacement organization. Because replacement recovery derives fresh
// deterministic folder and document ids using the owner's shared user-key epoch
// secret, both owner devices converge onto the same recreated folder and
// document and merge their full histories with zero peer conflicts.
test("owner multi-device billing-purge recovery converges stale and fresh devices without peer conflicts", async () => {
  const world = await scenario.create();
  const {
    alice,
    document,
    extraOwnerDevices: [initialFreshAlice],
    folder,
    memberDevices: [bobDevice],
    members: [bob],
    oldRef,
    staleAlice: initialStaleAlice,
  } = await setupPersistentSharedDocument(world, { extraOwnerDevices: 1 });
  if (!bob || !bobDevice || !initialFreshAlice) {
    throw new Error("Expected Bob and extra Alice devices");
  }

  let staleAlice = initialStaleAlice;
  let freshAlice = initialFreshAlice;
  const staleDocLocalId = await requireLocalDocumentId(
    staleAlice,
    document.documentId,
  );
  const freshDocLocalId = await requireLocalDocumentId(
    freshAlice,
    document.documentId,
  );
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

  await purgeAndAssertSingleOrg(oldOrgId);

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
  const fresh = await adoptAndSyncFreshOwnerDevice({
    device: freshAlice,
    localDocId: freshDocLocalId,
    oldOrgId,
    owner: alice,
    recoveredDocumentId: recoveredDocument.documentId,
    recoveredFolderId: recoveredFolder.id,
    recoveredOrgId: recovered.organizationId,
    world,
  });
  freshAlice = fresh.device;
  const freshDocStore = fresh.store;

  const recoveredRef = world.documentRef(recoveredDocument);
  const expected = "seed\nbob-before-purge\nalice-device-2\n";
  expect(freshDocStore.getSnapshot().text).toBe(expected);
  expect(await readText(staleAlice, recoveredRef)).toBe(expected);

  await expectFreshDeviceInReplacementReads(
    world,
    alice,
    recovered.organizationId,
    recoveredDocument,
    expected,
  );
  expectNoSecurityIncidents(world);
}, 300_000);

// Re-invited non-owner members receive recreated folders as fresh shares
// (#3588): Bob still holds his archived pre-purge folder and document in SQLite
// with his pre-purge edit. Because replacement recovery derived fresh folder
// and document ids, Bob hydrates the re-shared folder cleanly with zero SQLite
// collisions and zero CRDT rebind, keeps his archived pre-purge copy intact,
// and writes immediately with 200 OK.
test("re-invited member receives recreated folder as a fresh share without SQLite collision or CRDT rebind", async () => {
  const world = await scenario.create();
  const {
    alice,
    document,
    folder,
    memberDevices: [bobDevice],
    members: [bob],
    staleAlice: initialStaleAlice,
  } = await setupPersistentSharedDocument(world);
  if (!bob || !bobDevice) throw new Error("Expected Bob device");

  let staleAlice = initialStaleAlice;
  const staleDocLocalId = await requireLocalDocumentId(
    staleAlice,
    document.documentId,
  );
  const bobArchivedLocalId = await requireLocalDocumentId(
    bobDevice,
    document.documentId,
  );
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

  await purgeAndAssertSingleOrg(oldOrgId);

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

  // Bob receives the recreated folder as a fresh share (no pre-purge rebind).
  const {
    beforeWrites: bobBefore,
    recoveredRef,
    store: bobStore,
  } = await reinviteAndOpenRecoveredDocument(world, {
    expectedText: "seed\n",
    member: bob,
    memberDevice: bobDevice,
    owner: alice,
    ownerDevice: staleAlice,
    recoveredDocument,
    recoveredFolder,
  });

  // Bob's archived pre-purge local copy stays intact under its old id.
  const bobArchivedStore = bobDevice.sdk.documents.open(
    { containerId: folder.id, localId: bobArchivedLocalId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  await bobArchivedStore.ensureInitialized();
  expect(bobArchivedStore.getSnapshot().text).toBe("seed\nbob-before-purge\n");

  await bobStore.setText("seed\nbob-after-recovery\n");
  await waitForDocumentPendingWritesToSettle(
    bobDevice,
    recoveredDocument.documentId,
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

  await expectFreshDeviceInReplacementReads(
    world,
    alice,
    recovered.organizationId,
    recoveredDocument,
    expected,
  );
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
  const world = await scenario.create();
  const {
    alice,
    document,
    folder,
    memberDevices: [bobDevice, carolDevice],
    members: [bob, carol],
    oldRef,
    staleAlice: initialStaleAlice,
  } = await setupPersistentSharedDocument(world, {
    memberNames: ["bob", "carol"],
  });
  if (!bob || !carol || !bobDevice || !carolDevice) {
    throw new Error("Expected Bob and Carol devices");
  }

  let staleAlice = initialStaleAlice;
  const staleDocLocalId = await requireLocalDocumentId(
    staleAlice,
    document.documentId,
  );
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

  await purgeAndAssertSingleOrg(oldOrgId);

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
  const { store: carolStore } = await reinviteAndOpenRecoveredDocument(world, {
    expectedText: "seed\n",
    member: carol,
    memberDevice: carolDevice,
    owner: alice,
    ownerDevice: staleAlice,
    recoveredDocument,
    recoveredFolder,
  });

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
    await waitForDocumentPendingWritesToSettle(
      carolDevice,
      recoveredDocument.documentId,
      "Carol's write on fresh share to settle immediately without parking",
    );

    // Alice also writes live; both devices converge over realtime.
    await until(
      async () => recoveredDocStore.getSnapshot().text.includes("carol-after"),
      "Alice to receive Carol's edit",
    );
    await recoveredDocStore.setText("seed\ncarol-after\nalice-live\n");
    await waitForDocumentPendingWritesToSettle(
      staleAlice,
      recoveredDocument.documentId,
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

    await expectFreshDeviceInReplacementReads(
      world,
      alice,
      recovered.organizationId,
      recoveredDocument,
      expected,
    );
    expectNoSecurityIncidents(world);
  } finally {
    carolSocket.close();
    aliceSocket.close();
  }
}, 300_000);
