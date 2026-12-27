import { afterEach, expect, test } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";
import {
  type BatchProjectionResponseWire,
  field,
  isBatchProjectionResponse,
  isBatchPullPath,
  isContainerProjectionPath,
  isContainerProjectionWithMeta,
  isContainerProjectionWithoutMeta,
  isDocProjectionPath,
  isDocumentSyncPath,
  isObjectRecord,
  observedDocumentUpdateIds,
  omitUpdatesFromBatchPullResponse,
  omitUpdatesFromSyncResponse,
  substituteBatchProjectionItem,
} from "../harness/splitViewProxy";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function installProjectionReplay(
  device: Device,
  captured: {
    readonly container: BatchProjectionResponseWire;
    readonly document: BatchProjectionResponseWire;
  },
  ids: { readonly containerId: string; readonly documentId: string },
  state: { active: boolean; docHits: number },
): void {
  device.transport.rewriteResponses(isDocProjectionPath, (body) => {
    if (!state.active) return body;
    state.docHits += 1;
    return substituteBatchProjectionItem(
      body,
      captured.document,
      "documentId",
      ids.documentId,
    );
  });
  device.transport.rewriteResponses(isContainerProjectionWithMeta, (body) => {
    if (!state.active) return body;
    return substituteBatchProjectionItem(
      body,
      captured.container,
      "containerId",
      ids.containerId,
    );
  });
  device.transport.rewriteResponses(
    isContainerProjectionWithoutMeta,
    (body) => {
      if (!state.active) return body;
      return substituteBatchProjectionItem(
        body,
        captured.container,
        "containerId",
        ids.containerId,
        { omitMetadataDocument: true },
      );
    },
  );
}

function installUpdateOmission(
  device: Device,
  documentId: string,
  allowedIds: ReadonlySet<string>,
  state: { active: boolean; withheldCount: number },
): void {
  device.transport.rewriteResponses(isDocumentSyncPath(documentId), (body) => {
    if (!state.active || !isObjectRecord(body)) return body;
    return omitUpdatesFromSyncResponse(body, allowedIds, () => {
      state.withheldCount += 1;
    });
  });
  device.transport.rewriteResponses(isBatchPullPath, (body) => {
    if (!state.active) return body;
    return omitUpdatesFromBatchPullResponse(
      body,
      documentId,
      allowedIds,
      () => {
        state.withheldCount += 1;
      },
    );
  });
}

// Per-device transport split view (omission): a dishonest server withholds
// Alice's newer document updates from Bob while serving them to Carol.
// Omission is undetectable by design, so Bob records no false incident and
// suffers no local plaintext corruption even while editing concurrently from
// his stale view. Once the server stops withholding updates, every device
// converges on the same merged CRDT document.
test("update-omission split view between devices corrupts nothing and converges when honest serving resumes", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, folder, carol);
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");

  const ref = world.documentRef(document);
  expect(await readText(bobDevice, ref)).toBe("seed\n");
  expect(await readText(carolDevice, ref)).toBe("seed\n");

  const allowedUpdateIds = observedDocumentUpdateIds(
    bobDevice.transport.history,
    document.documentId,
  );
  expect(allowedUpdateIds.size).toBeGreaterThanOrEqual(1);

  const omission = { active: true, withheldCount: 0 };
  installUpdateOmission(
    bobDevice,
    document.documentId,
    allowedUpdateIds,
    omission,
  );

  // Alice writes two newer revisions; Carol receives both while Bob's view stays frozen.
  await world.editDocument(alice, document, "seed\nalice v2\n");
  await world.editDocument(alice, document, "seed\nalice v2\nalice v3\n");
  expect(await readText(carolDevice, ref)).toBe("seed\nalice v2\nalice v3\n");

  expect(await readText(bobDevice, ref)).toBe("seed\n");
  expect(omission.withheldCount).toBeGreaterThanOrEqual(1);

  // Bob edits concurrently from his stale view. His write commits on the
  // honest API while Alice's newer updates remain withheld from him.
  const bobStore = await readDocument(bobDevice, ref);
  if (!bobStore) throw bobDevice.failure("cannot open document");
  await bobStore.setText("seed\nbob concurrent\n");
  await bobDevice.idle();
  expect(bobStore.getSnapshot().text).toBe("seed\nbob concurrent\n");

  const carolMerged = await readText(carolDevice, ref);
  expect(carolMerged).toContain("alice v2");
  expect(carolMerged).toContain("alice v3");
  expect(carolMerged).toContain("bob concurrent");
  expectNoSecurityIncidents(world);

  // End the split view: Bob pulls the previously withheld updates and every
  // device (plus a fresh install) converges on the exact same CRDT merge.
  omission.active = false;
  expect(await readText(bobDevice, ref)).toBe(carolMerged);
  expect(await readText(aliceDevice, ref)).toBe(carolMerged);
  const freshBob = await world.newDevice(bob);
  expect(await readText(freshBob, ref)).toBe(carolMerged);
  expectNoSecurityIncidents(world);
}, 180_000);

// Per-device transport split view (pre-revocation manifest replay): after
// Alice revokes Bob and writes secret post-revocation text, a dishonest server
// replays the pre-revocation document and container projections to two of
// Carol's devices.
// - Checkpointed `carolCheckpointed` (which already saw the revocation) detects
//   `rollback`, refuses to write to the rolled-back grant (disclosing nothing
//   to revoked Bob), and recovers cleanly once honest serving resumes while
//   keeping the incident on its ledger.
// - Uncheckpointed `carolFresh` cannot detect replay by design (no incident),
//   corrupts no local plaintext while seeing the pre-revocation view, and
//   converges on Alice's and Carol's post-revocation edits once honest serving
//   resumes.
test("pre-revocation manifest replay split view is detected by a checkpointed device and recovers when honest", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const carol = await world.register("carol", { persistent: true });
  await world.addToOrganization(alice, carol);
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");

  const ref = world.documentRef(document);
  expect(await readText(bobDevice, ref)).toBe("seed\n");

  // Capture complete, self-contained pre-revocation projections (stripping
  // `knownCitations` so no manifest, KEK level, or directory bundle is omitted)
  // and the pre-revocation document sync response during Carol's initial sync.
  // Install the capture hooks before sharing so a realtime hint cannot pull
  // the initial copy before capture starts.
  let capturing = true;
  let capturedDoc: BatchProjectionResponseWire | null = null;
  let capturedContainer: BatchProjectionResponseWire | null = null;
  let capturedSync: unknown = null;
  const stripCitations = (body: unknown): unknown => {
    if (!capturing || !isObjectRecord(body)) return body;
    const { knownCitations: _omitted, ...rest } = body;
    return rest;
  };
  carolDevice.transport.rewriteRequests(isDocProjectionPath, stripCitations);
  carolDevice.transport.rewriteRequests(
    isContainerProjectionPath,
    stripCitations,
  );
  carolDevice.transport.rewriteResponses(isDocProjectionPath, (body) => {
    if (
      capturing &&
      isBatchProjectionResponse(body) &&
      body.results.some(
        (item) => field(item, "documentId") === document.documentId,
      )
    ) {
      capturedDoc = body;
    }
    return body;
  });
  carolDevice.transport.rewriteResponses(isContainerProjectionPath, (body) => {
    if (
      capturing &&
      isBatchProjectionResponse(body) &&
      body.results.some(
        (item) =>
          field(item, "containerId") === folder.id &&
          ("metadataDocument" in item || "metadataDocumentFailure" in item),
      )
    ) {
      capturedContainer = body;
    }
    return body;
  });
  carolDevice.transport.rewriteResponses(
    isDocumentSyncPath(document.documentId),
    (body) => {
      const updates = field(body, "updates");
      if (capturing && Array.isArray(updates) && updates.length > 0) {
        capturedSync = body;
      }
      return body;
    },
  );
  carolDevice.transport.rewriteResponses(isBatchPullPath, (body) => {
    if (!capturing) return body;
    const results = field(body, "results");
    if (!Array.isArray(results)) return body;
    for (const item of results) {
      if (field(item, "documentId") !== document.documentId) continue;
      const sync = field(item, "sync");
      const updates = field(sync, "updates");
      if (Array.isArray(updates) && updates.length > 0) {
        capturedSync = sync;
      }
    }
    return body;
  });

  await world.shareWithUser(alice, folder, carol);
  expect(await readText(carolDevice, ref)).toBe("seed\n");
  await carolDevice.idle();
  capturing = false;

  if (!capturedDoc || !capturedContainer || !capturedSync) {
    throw new Error(
      "Expected captured pre-revocation projections and sync response",
    );
  }
  const captured = { container: capturedContainer, document: capturedDoc };
  const ids = { containerId: folder.id, documentId: document.documentId };

  // Alice revokes Bob and writes secret text under the rotated post-revocation
  // grant. Checkpointed `carolDevice` observes the revocation and new text.
  await world.revoke(alice, folder, bob);
  await world.editDocument(alice, document, "seed\nsecret after revoke\n");
  expect(await readText(carolDevice, ref)).toBe("seed\nsecret after revoke\n");
  expect(await readText(bobDevice, ref)).toBe("seed\n");

  // Restart Carol's device so in-memory projection caches are empty while its
  // SQLite post-revocation checkpoints stay intact, then turn on pre-revocation
  // projection replay.
  const carolCheckpointed = await world.restartDevice(carol, carolDevice);
  const carolReplay = { active: true, docHits: 0 };
  installProjectionReplay(carolCheckpointed, captured, ids, carolReplay);

  await expect(
    world.editDocument(
      carol,
      document,
      "seed\nsecret after revoke\ncarol under replay\n",
      carolCheckpointed,
    ),
  ).rejects.toThrow("access manifest is older than the local checkpoint");
  expect(carolReplay.docHits).toBeGreaterThanOrEqual(1);
  expect(incidentCodes(carolCheckpointed)).toContain("rollback document.sync");
  expect(await readText(bobDevice, ref)).toBe("seed\n");

  // Meanwhile, a fresh uncheckpointed device of Carol receives a consistent
  // frozen pre-revocation view (pre-revocation projections + pre-revocation
  // sync response). Replay without a checkpoint is undetectable by design.
  const carolFresh = await world.newDevice(carol);
  const freshReplay = { active: true, docHits: 0 };
  installProjectionReplay(carolFresh, captured, ids, freshReplay);
  carolFresh.transport.overrideResponses(
    isDocumentSyncPath(document.documentId),
    () => (freshReplay.active ? Response.json(capturedSync) : null),
  );
  carolFresh.transport.rewriteResponses(isBatchPullPath, (body) => {
    if (!freshReplay.active || !isObjectRecord(body)) return body;
    const results = field(body, "results");
    if (!Array.isArray(results)) return body;
    let changed = false;
    const nextResults = results.map((item) => {
      if (
        isObjectRecord(item) &&
        field(item, "documentId") === document.documentId
      ) {
        changed = true;
        return { documentId: document.documentId, sync: capturedSync };
      }
      return item;
    });
    return changed ? { ...body, results: nextResults } : body;
  });

  expect(await readText(carolFresh, ref)).toBe("seed\n");
  expect(freshReplay.docHits).toBeGreaterThanOrEqual(1);
  expect(incidentCodes(carolFresh)).toEqual([]);

  // End the split view on both devices: honest serving resumes. Both devices
  // converge without a restart or manual cache eviction; `carolCheckpointed`
  // keeps its rollback incident.
  carolReplay.active = false;
  freshReplay.active = false;

  await world.editDocument(
    carol,
    document,
    "seed\nsecret after revoke\ncarol after heal\n",
    carolCheckpointed,
  );
  expect(await readText(aliceDevice, ref)).toBe(
    "seed\nsecret after revoke\ncarol after heal\n",
  );
  expect(await readText(carolFresh, ref)).toBe(
    "seed\nsecret after revoke\ncarol after heal\n",
  );
  expect(await readText(bobDevice, ref)).toBe("seed\n");
  expect(incidentCodes(carolCheckpointed)).toContain("rollback document.sync");
  expect(incidentCodes(carolFresh)).toEqual([]);
  expect(incidentCodes(aliceDevice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 180_000);
