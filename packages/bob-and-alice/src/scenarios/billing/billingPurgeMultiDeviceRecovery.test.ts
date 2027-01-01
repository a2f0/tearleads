import { expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { documentWrite } from "../../harness/transport";
import { useScenarioWorld } from "../scenarioSetup.testUtils";
import {
  adoptAndSyncFreshOwnerDevice,
  purgeAndAssertSingleOrg,
  recoverAndRepublishDocument,
  requireLocalDocumentId,
  setupPersistentSharedDocument,
  waitForDocumentPendingWritesToSettle,
} from "./billingPurgeRecovery.testUtils";

const scenario = useScenarioWorld();

// Regression test for 3-device personal-org billing-purge recovery under
// per-device `document_peer_owners`:
// - `staleAlice` holds Bob's first pre-purge edit (`peerBob: [0, k)`), then
//   goes offline.
// - Bob adds a second pre-purge edit (`peerBob: [k, n)`), which BOTH
//   `freshAlice1` and `freshAlice2` pull before the purge.
// - `staleAlice` recovers first and republishes `peerBob: [0, k)` under
//   `recoveryRepublish: true` (user-scoped recovery claim).
// - Both `freshAlice1` and `freshAlice2` recover and republish `peerBob: [k, n)`
//   without hitting `409 document_sync_peer_owned`, without rebasing Bob's
//   pre-purge ops onto two independent fresh peers, and without duplicating
//   Bob's text.
// - After recovery, post-purge live edits use fresh rotated `peer_salt` peers
//   with strict per-device peer ownership.
test("three-device owner billing-purge recovery merges partially-seen collaborator peer without duplication", async () => {
  const world = await scenario.create();
  const {
    alice,
    document,
    extraOwnerDevices: [initialFresh1, initialFresh2],
    folder,
    memberDevices: [bobDevice],
    members: [bob],
    oldRef,
    staleAlice: initialStaleAlice,
  } = await setupPersistentSharedDocument(world, { extraOwnerDevices: 2 });
  if (!bob || !bobDevice || !initialFresh1 || !initialFresh2) {
    throw new Error("Expected Bob and two extra Alice devices");
  }

  let staleAlice = initialStaleAlice;
  let freshAlice1 = initialFresh1;
  let freshAlice2 = initialFresh2;

  // Bob commits part 1 while all three Alice devices are online so `staleAlice`
  // holds a strict prefix of Bob's peer when it later recovers first.
  await world.editDocument(bob, document, "seed\nbob-part-1\n", bobDevice);
  for (const device of [staleAlice, freshAlice1, freshAlice2]) {
    expect(await readText(device, oldRef)).toBe("seed\nbob-part-1\n");
  }

  const staleDocLocalId = await requireLocalDocumentId(
    staleAlice,
    document.documentId,
  );
  const freshDocLocalId1 = await requireLocalDocumentId(
    freshAlice1,
    document.documentId,
  );
  const freshDocLocalId2 = await requireLocalDocumentId(
    freshAlice2,
    document.documentId,
  );
  await staleAlice.idle();
  await freshAlice1.idle();
  await freshAlice2.idle();
  await bobDevice.idle();

  // `staleAlice` goes offline before Bob commits part 2 on the same peer.
  const oldOrgId = staleAlice.organizationId;
  staleAlice = await world.reloadDevice(alice, staleAlice, false);
  await world.editDocument(
    bob,
    document,
    "seed\nbob-part-1\nbob-part-2\n",
    bobDevice,
  );
  expect(await readText(freshAlice1, oldRef)).toBe(
    "seed\nbob-part-1\nbob-part-2\n",
  );
  expect(await readText(freshAlice2, oldRef)).toBe(
    "seed\nbob-part-1\nbob-part-2\n",
  );
  await freshAlice1.idle();
  await freshAlice2.idle();

  await purgeAndAssertSingleOrg(oldOrgId);

  // `staleAlice` recovers first, seeding `peerBob`'s prefix `[0, k)`.
  const { ownerDevice, recovered, recoveredDocument, recoveredFolder } =
    await recoverAndRepublishDocument({
      document,
      expectedSeedText: "seed\nbob-part-1\n",
      folder,
      oldOrgId,
      owner: alice,
      staleDocLocalId,
      staleOwner: staleAlice,
      world,
    });
  staleAlice = ownerDevice;

  // Both `freshAlice1` and `freshAlice2` recover and extend `peerBob` to `n`.
  const adoptParams = {
    oldOrgId,
    owner: alice,
    recoveredDocumentId: recoveredDocument.documentId,
    recoveredFolderId: recoveredFolder.id,
    recoveredOrgId: recovered.organizationId,
    world,
  };
  const fresh1 = await adoptAndSyncFreshOwnerDevice({
    ...adoptParams,
    device: freshAlice1,
    localDocId: freshDocLocalId1,
  });
  freshAlice1 = fresh1.device;

  const fresh2 = await adoptAndSyncFreshOwnerDevice({
    ...adoptParams,
    device: freshAlice2,
    localDocId: freshDocLocalId2,
  });
  freshAlice2 = fresh2.device;

  for (const [label, device, before] of [
    ["freshAlice1", freshAlice1, fresh1.beforeWrites],
    ["freshAlice2", freshAlice2, fresh2.beforeWrites],
  ] as const) {
    const writes = device.transport.history
      .slice(before)
      .filter(documentWrite(recoveredDocument.documentId))
      .map(({ status, errorCode }) => ({ label, status, errorCode }));
    expect(writes).not.toContainEqual(
      expect.objectContaining({ errorCode: "document_sync_peer_owned" }),
    );
  }

  const recoveredRef = world.documentRef(recoveredDocument);
  const expected = "seed\nbob-part-1\nbob-part-2\n";
  expect(await readText(staleAlice, recoveredRef)).toBe(expected);
  expect(await readText(freshAlice1, recoveredRef)).toBe(expected);
  expect(await readText(freshAlice2, recoveredRef)).toBe(expected);

  // Verify post-purge live edits still converge cleanly on fresh rotated peers.
  await fresh1.store.setText(`${expected}alice-post-purge\n`);
  await waitForDocumentPendingWritesToSettle(
    freshAlice1,
    recoveredDocument.documentId,
    "post-purge live edit to settle",
  );
  await freshAlice1.idle();
  const afterLive = `${expected}alice-post-purge\n`;
  expect(await readText(staleAlice, recoveredRef)).toBe(afterLive);
  expect(await readText(freshAlice2, recoveredRef)).toBe(afterLive);
  expectNoSecurityIncidents(world);
}, 300_000);
