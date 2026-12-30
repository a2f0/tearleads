import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
} from "@tearleads/api-shared/schema";
import { ListRecoverableDocumentAttachmentsResponseSchema } from "@tearleads/validators/response";
import { eq, sql } from "drizzle-orm";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import {
  insertFixtureBlobRow,
  insertFixtureBlobWriteHeader,
  insertSignedAttachmentBindEvent,
} from "../../../test/helpers/documents/recoverableAttachmentFixtures";
import {
  asVerifiedContainerManifest,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { requireAuth } from "../../middleware/session";
import { createDocumentAttachmentsRoute } from "./attachments";

test("recoverable attachment listing paginates past >500 detached rows and filters by slotId", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const runtime = createServiceTestRuntime();
  const route = createDocumentAttachmentsRoute({ requireAuth, runtime });
  const headers = { Authorization: `Bearer ${owner.token}` };

  // Seed one shared blob and one signed event template, then bulk-insert 520
  // detached bindings (519 noise rows + 1 oldest target slot) to exercise
  // pagination past the 500-row mark without 520 ML-DSA signatures.
  const blob = await insertFixtureBlobRow({
    byteLength: 10,
    organizationId,
    sha256: "c".repeat(64),
  });

  const targetBindingId = crypto.randomUUID();
  const signedAt = "2026-06-01T00:00:00.000Z";
  const { eventHash, signerKeyFingerprint } =
    await insertSignedAttachmentBindEvent({
      bindingId: targetBindingId,
      blobId: blob.id,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      organizationId,
      owner,
      signedAt,
      slotId: "slot-target",
    });

  // Insert active binding briefly to derive valid blob KEK targets, then detach.
  await db.insert(attachmentBindings).values({
    attachmentEventHash: eventHash,
    blobId: blob.id,
    documentId: document.id,
    documentManifestHash: document.manifestHash,
    id: targetBindingId,
    slotId: "slot-target",
  });
  const currentTargets = await resolveCurrentBlobKekTargets(blob.id, db);
  const [epoch] = await db
    .insert(blobContentKeyEpochs)
    .values({
      blobId: blob.id,
      contentKeyEpoch: 1,
      targetHash: currentTargets.blobKeyTargetHash,
    })
    .returning({ id: blobContentKeyEpochs.id });
  if (!epoch) throw new Error("Failed to insert blob content-key epoch");
  const templateTarget = currentTargets.targets[0];
  if (!templateTarget) throw new Error("Expected blob KEK target");

  const noiseCount = 519;
  const noiseIds = Array.from({ length: noiseCount }, () =>
    crypto.randomUUID(),
  );
  const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  await db.insert(attachmentBindings).values(
    noiseIds.map((id, index) => ({
      attachmentEventHash: eventHash,
      blobId: blob.id,
      detachedAt: new Date(baseMs - index * 1000),
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      id,
      slotId: "slot-flood",
    })),
  );
  // Make the target binding the oldest detachment (#520).
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date(baseMs - (noiseCount + 1) * 1000) })
    .where(eq(attachmentBindings.id, targetBindingId));

  // Give every detached binding its target envelope so all 520 appear in pages.
  await db.insert(blobContentKeyTargets).values(
    [targetBindingId, ...noiseIds].map((bindingId) => ({
      ...templateTarget,
      ...contentKeyEnvelopeFixture("Blob", `wrapped:${bindingId}`),
      bindingId,
      blobContentKeyEpochId: epoch.id,
      bundleTargetHash: currentTargets.blobKeyTargetHash,
    })),
  );
  await insertFixtureBlobWriteHeader({
    blobId: blob.id,
    ciphertextHash: "c".repeat(64),
    currentTargets,
    organizationId,
    owner,
    signedAt,
    signerKeyFingerprint,
  });

  // Seed 105 NEWER unrecoverable detached bindings (pointing at a blob whose
  // latest epoch has no target for these bindings, simulating superseded wraps
  // on a deduplicated blob) so a post-LIMIT filter would return an empty page 1.
  const unrecoverableBlob = await insertFixtureBlobRow({
    byteLength: 10,
    organizationId,
    sha256: "d".repeat(64),
  });
  await db.insert(attachmentBindings).values(
    Array.from({ length: 105 }, (_, index) => ({
      attachmentEventHash: eventHash,
      blobId: unrecoverableBlob.id,
      detachedAt: new Date(baseMs + (index + 60) * 1000),
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      id: crypto.randomUUID(),
      slotId: "slot-target",
    })),
  );

  // 1. Invalid limit > 100 and loose beforeDetachedAt values are rejected 400.
  for (const invalidQuery of [
    "limit=101",
    "beforeDetachedAt=2026",
    "beforeDetachedAt=1",
  ]) {
    expect(
      (
        await route.request(
          `/documents/${document.id}/attachments/recoverable?${invalidQuery}`,
          { headers },
        )
      ).status,
    ).toBe(400);
  }

  // 1b. Download and bytes endpoints also return 404 for unrecoverable rows
  // lacking latest-epoch targets, matching the list route scope.
  for (const suffix of ["download", "bytes"]) {
    expect(
      (
        await route.request(
          `/documents/${document.id}/attachments/recoverable/${unrecoverableBlob.id}/${suffix}`,
          { headers },
        )
      ).status,
    ).toBe(404);
  }

  // 2. Filtering by `slotId=slot-target` skips all 105 newer unrecoverable rows
  // in SQL and finds the oldest recoverable binding in 1 query despite 519
  // newer flood bindings in `slot-flood`.
  const filteredRes = await route.request(
    `/documents/${document.id}/attachments/recoverable?slotId=slot-target`,
    { headers },
  );
  expect(filteredRes.status).toBe(200);
  const filtered = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await filteredRes.json(),
  ).attachments;
  expect(filtered.map((item) => item.bindingId)).toEqual([targetBindingId]);

  // 3. Keyset pagination across all 520 recoverable rows skips the 105 newer
  // unrecoverable rows in SQL, returns full 100-row pages until the tail, and
  // reaches #520 with zero duplicates.
  const collectedIds: string[] = [];
  let afterBindingId: string | undefined;
  let beforeDetachedAt: string | undefined;
  let pages = 0;
  for (;;) {
    const params = new URLSearchParams({ limit: "100" });
    if (afterBindingId) params.set("afterBindingId", afterBindingId);
    if (beforeDetachedAt) params.set("beforeDetachedAt", beforeDetachedAt);
    const res = await route.request(
      `/documents/${document.id}/attachments/recoverable?${params.toString()}`,
      { headers },
    );
    expect(res.status).toBe(200);
    const page = ListRecoverableDocumentAttachmentsResponseSchema.parse(
      await res.json(),
    ).attachments;
    pages += 1;
    collectedIds.push(...page.map((item) => item.bindingId));
    if (page.length < 100) break;
    const last = page.at(-1);
    afterBindingId = last?.bindingId;
    beforeDetachedAt = last?.detachedAt;
  }

  expect(pages).toBe(6);
  expect(collectedIds).toHaveLength(520);
  expect(new Set(collectedIds).size).toBe(520);
  expect(collectedIds.at(-1)).toBe(targetBindingId);

  // 4. Microsecond-precision fallback when the anchor row is deleted by GC
  // between pages: two rows inside the SAME millisecond must not lose the
  // older sibling when the newer anchor disappears.
  const newerMicroId = crypto.randomUUID();
  const olderMicroId = crypto.randomUUID();
  await db.insert(attachmentBindings).values([
    {
      attachmentEventHash: eventHash,
      blobId: blob.id,
      detachedAt: sql`'2026-06-01 12:00:05.123900'::timestamp`,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      id: newerMicroId,
      slotId: "slot-micro",
    },
    {
      attachmentEventHash: eventHash,
      blobId: blob.id,
      detachedAt: sql`'2026-06-01 12:00:05.123200'::timestamp`,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      id: olderMicroId,
      slotId: "slot-micro",
    },
  ]);
  await db.insert(blobContentKeyTargets).values(
    [newerMicroId, olderMicroId].map((bindingId) => ({
      ...templateTarget,
      ...contentKeyEnvelopeFixture("Blob", `wrapped:${bindingId}`),
      bindingId,
      blobContentKeyEpochId: epoch.id,
      bundleTargetHash: currentTargets.blobKeyTargetHash,
    })),
  );

  const microPage1Res = await route.request(
    `/documents/${document.id}/attachments/recoverable?slotId=slot-micro&limit=1`,
    { headers },
  );
  expect(microPage1Res.status).toBe(200);
  const microPage1 = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await microPage1Res.json(),
  ).attachments;
  expect(microPage1).toHaveLength(1);
  expect(microPage1[0]?.bindingId).toBe(newerMicroId);
  expect(microPage1[0]?.detachedAt).toBe("2026-06-01T12:00:05.123900Z");

  // Delete the anchor row (simulating GC) before requesting page 2.
  await db
    .delete(attachmentBindings)
    .where(eq(attachmentBindings.id, newerMicroId));

  const microPage2Params = new URLSearchParams({
    afterBindingId: newerMicroId,
    beforeDetachedAt: microPage1[0]?.detachedAt ?? "",
    limit: "1",
    slotId: "slot-micro",
  });
  const microPage2Res = await route.request(
    `/documents/${document.id}/attachments/recoverable?${microPage2Params.toString()}`,
    { headers },
  );
  expect(microPage2Res.status).toBe(200);
  const microPage2 = ListRecoverableDocumentAttachmentsResponseSchema.parse(
    await microPage2Res.json(),
  ).attachments;
  expect(microPage2.map((item) => item.bindingId)).toEqual([olderMicroId]);
}, 30_000);
