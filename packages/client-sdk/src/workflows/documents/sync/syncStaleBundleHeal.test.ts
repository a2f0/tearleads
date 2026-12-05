import { expect, test } from "bun:test";
import { createLoroPendingUpdate } from "../../../../test/helpers/workflows/documentSyncFixtures";
import {
  createStaleBundleSyncFixture,
  createUnbridgedStaleBundleSyncFixture,
} from "../../../../test/helpers/workflows/staleBundleSyncFixture";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";

function writeHeaderEpoch(update: { writeHeader: Record<string, unknown> }) {
  return Reflect.get(update.writeHeader, "contentKeyEpoch");
}

test("buildMaterializedDocumentSyncPlan heals a stale bundle baseline-free with a fresh key, DEK bridge, and sealed keyring", async () => {
  const fixture = await createStaleBundleSyncFixture();
  const pendingUpdate = await createLoroPendingUpdate("stale heal edit");

  const materialized = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [pendingUpdate],
    signedAt: "2026-07-26T00:00:00.000Z",
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.staleWriterProjection,
  });

  expect(materialized.healedStaleContentKeyBundle).toBe(true);
  expect(materialized.contentKey).toHaveLength(32);
  expect(materialized.contentKey).not.toEqual(fixture.contentKey);

  const { request } = materialized.plan;
  expect(request.contentKeyEpoch).toBe(fixture.staleBundle.contentKeyEpoch + 1);
  expect(request.contentKeyBundle?.contentKeyEpoch).toBe(
    fixture.staleBundle.contentKeyEpoch + 1,
  );
  expect(request.expectedTargetHash).toBe(
    fixture.staleWriterProjection.documentKekTargets.documentKeyTargetHash,
  );
  expect(request.contentKeyBundle?.targets[0]?.containerKeyEpochId).toBe(
    fixture.rotatedTarget.containerKeyEpochId,
  );
  expect(request.contentKeyBundle?.targets[0]?.wrappedKey).not.toBe(
    fixture.staleBundle.targets[0]?.wrappedKey,
  );
  expect(request.contentKeyBundle?.signedBundle).toBeDefined();
  expect(request.contentKeyBundle?.predecessorBridge).toBeDefined();
  expect(request.contentKeyBundle?.sealedKeyring).toBeDefined();
  expect(request.outgoingUpdates).toHaveLength(1);
  expect(request.outgoingUpdates[0]?.id).toBe(pendingUpdate.id);
  expect(
    request.outgoingUpdates[0] && writeHeaderEpoch(request.outgoingUpdates[0]),
  ).toBe(fixture.staleBundle.contentKeyEpoch + 1);
});

test("a read-only stale bundle degrades when its target predates the current path", async () => {
  const fixture = await createUnbridgedStaleBundleSyncFixture();

  const materialized = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [],
    signedAt: "2026-07-26T00:00:00.000Z",
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.staleWriterProjection,
  });

  expect(materialized.healedStaleContentKeyBundle).toBe(false);
  expect(materialized.contentKey).toHaveLength(0);
  const { plan } = materialized;
  expect(plan.request.contentKeyBundle).toBeUndefined();
  expect(plan.request.contentKeyEpoch).toBe(
    fixture.staleBundle.contentKeyEpoch,
  );
  expect(plan.request.expectedTargetHash).toBe(fixture.staleBundle.targetHash);
  expect(plan.documentKekTargets.documentKeyTargetHash).toBe(
    fixture.staleBundle.targetHash,
  );
});

test("consumers that cannot heal reject a stale content-key bundle outright", async () => {
  const fixture = await createStaleBundleSyncFixture();

  await expect(
    assertDocumentWriterProjectionConsistent(fixture.staleWriterProjection, {
      trustedLocalProjection: true,
    }),
  ).rejects.toThrow("Document writer projection content-key bundle is stale");
});
