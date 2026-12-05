import { expect, test } from "bun:test";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesInVersionRange,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createStaleBundleSyncFixture } from "../../../../../test/helpers/workflows/staleBundleSyncFixture";
import { createPendingUpdateFields } from "../../../../data/documents/documentSync";
import { buildMaterializedDocumentSyncPlan } from "../../../../workflows/documents/syncPlan/syncPlanMaterial";
import { planQueuedUpdateMerge } from "./syncQueueMergePlan";

test("a stale-bundle heal carries a merged queued row with epoch-opening bundle artifacts", async () => {
  const fixture = await createStaleBundleSyncFixture();
  const doc = await createDocument("stale-heal-merged-writer");
  const rows = ["a", "ab", "abc"].map((text) => {
    const before = encodeVersionVector(doc);
    doc.getText("text").update(text);
    doc.commit();
    const fields = createPendingUpdateFields(exportUpdatesSince(doc, before));
    if (!fields) throw new Error("expected an update");
    return { id: crypto.randomUUID(), origin: "local" as const, ...fields };
  });
  const [group] = planQueuedUpdateMerge({ doc, rows });
  if (!group) throw new Error("expected a merge group");
  const blob = exportUpdatesInVersionRange(
    doc,
    group.partialStartVersionVector,
    group.partialEndVersionVector,
  );
  const fields = blob ? createPendingUpdateFields(blob) : null;
  if (!fields) throw new Error("expected merged fields");
  const merged = { id: crypto.randomUUID(), ...fields };

  const materialized = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [merged],
    signedAt: "2026-07-26T00:00:00.000Z",
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.staleWriterProjection,
  });

  expect(materialized.healedStaleContentKeyBundle).toBe(true);
  expect(
    materialized.plan.request.contentKeyBundle?.signedBundle,
  ).toBeDefined();
  expect(
    materialized.plan.request.contentKeyBundle?.predecessorBridge,
  ).toBeDefined();
  expect(
    materialized.plan.request.contentKeyBundle?.sealedKeyring,
  ).toBeDefined();
  const { outgoingUpdates } = materialized.plan.request;
  expect(outgoingUpdates).toHaveLength(1);
  expect(outgoingUpdates[0]?.id).toBe(merged.id);
  expect(outgoingUpdates[0]?.partialEndVersionVector).toBe(
    merged.partialEndVersionVector,
  );
});
