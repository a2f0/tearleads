import { afterEach, expect, test } from "bun:test";
import { purgeOrganizationForTest } from "@tearleads/api/test-runtime";
import { readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { documentWrite } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";
import {
  recoverAndRepublishDocument,
  recoverPersonalOrganization,
} from "./billingPurgeRecovery.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function adoptAndSyncFreshOwnerDevice(input: {
  readonly device: Awaited<ReturnType<World["newDevice"]>>;
  readonly localDocId: string;
  readonly oldOrgId: string;
  readonly owner: Awaited<ReturnType<World["register"]>>;
  readonly recoveredDocumentId: string;
  readonly recoveredFolderId: string;
  readonly recoveredOrgId: string;
  readonly world: World;
}) {
  const recovered = await recoverPersonalOrganization(
    input.device,
    input.oldOrgId,
    { expectBillingRequired: false },
  );
  expect(recovered.organizationId).toBe(input.recoveredOrgId);
  const reloaded = await input.world.reloadDevice(input.owner, input.device);
  const tree = await reloaded.tree();
  await tree.refresh();
  tree.requestSync();
  await reloaded.idle();

  const activeLocalId =
    (await reloaded.sdk.documents.findLocalIdByDocumentId(
      input.recoveredDocumentId,
    )) ?? input.localDocId;
  const beforeWrites = reloaded.transport.history.length;
  const store = reloaded.sdk.documents.open({
    containerId: input.recoveredFolderId,
    localId: activeLocalId,
  });
  await store.ensureInitialized();
  await store.requestRemoteSyncAndWait(new AbortController().signal);
  await reloaded.idle();
  await until(
    async () =>
      store.getSnapshot().documentId === input.recoveredDocumentId &&
      !(
        await reloaded.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.localId === activeLocalId),
    "fresh owner device to adopt replacement document and merge its history",
  );
  return { beforeWrites, device: reloaded, store };
}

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
  let freshAlice1 = await world.newDevice(alice, { persistent: true });
  let freshAlice2 = await world.newDevice(alice, { persistent: true });
  const oldRef = world.documentRef(document);
  expect(await readText(staleAlice, oldRef)).toBe("seed\n");
  expect(await readText(freshAlice1, oldRef)).toBe("seed\n");
  expect(await readText(freshAlice2, oldRef)).toBe("seed\n");
  expect(await readText(bobDevice, oldRef)).toBe("seed\n");

  // Bob commits part 1 while all three Alice devices are online so `staleAlice`
  // holds a strict prefix of Bob's peer when it later recovers first.
  await world.editDocument(bob, document, "seed\nbob-part-1\n", bobDevice);
  expect(await readText(staleAlice, oldRef)).toBe("seed\nbob-part-1\n");
  expect(await readText(freshAlice1, oldRef)).toBe("seed\nbob-part-1\n");
  expect(await readText(freshAlice2, oldRef)).toBe("seed\nbob-part-1\n");

  const staleDocLocalId =
    await staleAlice.sdk.documents.findLocalIdByDocumentId(document.documentId);
  const freshDocLocalId1 =
    await freshAlice1.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
  const freshDocLocalId2 =
    await freshAlice2.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
  if (!staleDocLocalId || !freshDocLocalId1 || !freshDocLocalId2) {
    throw new Error("Expected local doc ids on all three owner devices");
  }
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

  expect(await purgeOrganizationForTest(oldOrgId)).toEqual({
    claimed: 1,
    failed: 0,
    purged: 1,
  });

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
  const fresh1 = await adoptAndSyncFreshOwnerDevice({
    device: freshAlice1,
    localDocId: freshDocLocalId1,
    oldOrgId,
    owner: alice,
    recoveredDocumentId: recoveredDocument.documentId,
    recoveredFolderId: recoveredFolder.id,
    recoveredOrgId: recovered.organizationId,
    world,
  });
  freshAlice1 = fresh1.device;

  const fresh2 = await adoptAndSyncFreshOwnerDevice({
    device: freshAlice2,
    localDocId: freshDocLocalId2,
    oldOrgId,
    owner: alice,
    recoveredDocumentId: recoveredDocument.documentId,
    recoveredFolderId: recoveredFolder.id,
    recoveredOrgId: recovered.organizationId,
    world,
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
  await until(
    async () =>
      !(
        await freshAlice1.sdk.containerContents
          .documentQueries()
          .listPendingWrites()
      ).some((item) => item.remoteId === recoveredDocument.documentId),
    "post-purge live edit to settle",
  );
  await freshAlice1.idle();
  const afterLive = `${expected}alice-post-purge\n`;
  expect(await readText(staleAlice, recoveredRef)).toBe(afterLive);
  expect(await readText(freshAlice2, recoveredRef)).toBe(afterLive);
  expectNoSecurityIncidents(world);
}, 300_000);
