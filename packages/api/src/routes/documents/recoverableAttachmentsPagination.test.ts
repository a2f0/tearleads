import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import { ListRecoverableDocumentAttachmentsResponseSchema } from "@tearleads/validators/response";
import { eq, sql } from "drizzle-orm";
import {
  insertFixtureBlobRow,
  seedBulkDetachedRecoverableBindings,
} from "../../../test/helpers/documents/recoverableAttachmentFixtures";
import {
  asVerifiedContainerManifest,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { requireAuth } from "../../middleware/session";
import { createDocumentAttachmentsRoute } from "./attachments";

test("recoverable attachment listing paginates past >500 detached rows and filters by slotId", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const runtime = createServiceTestRuntime();
  const route = createDocumentAttachmentsRoute({ requireAuth, runtime });
  const headers = { Authorization: `Bearer ${owner.token}` };
  const requestRecoverable = (suffix: string) =>
    route.request(
      `/documents/${document.id}/attachments/recoverable${suffix}`,
      {
        headers,
      },
    );
  const listRecoverablePage = async (query: string) => {
    const res = await requestRecoverable(`?${query}`);
    expect(res.status).toBe(200);
    return ListRecoverableDocumentAttachmentsResponseSchema.parse(
      await res.json(),
    ).attachments;
  };

  // Seed one shared blob and one signed event template, then bulk-insert 520
  // detached bindings (519 noise rows + 1 oldest target slot) to exercise
  // pagination past the 500-row mark without 520 ML-DSA signatures.
  const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const { blob, eventHash, insertTargetsForBindings, targetBindingId } =
    await seedBulkDetachedRecoverableBindings({
      baseMs,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      noiseCount: 519,
      organizationId,
      owner,
      sha256: "c".repeat(64),
      signedAt: "2026-06-01T00:00:00.000Z",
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
    expect((await requestRecoverable(`?${invalidQuery}`)).status).toBe(400);
  }

  // 1b. Download and bytes endpoints also return 404 for unrecoverable rows
  // lacking latest-epoch targets, matching the list route scope.
  for (const suffix of ["download", "bytes"]) {
    expect(
      (await requestRecoverable(`/${unrecoverableBlob.id}/${suffix}`)).status,
    ).toBe(404);
  }

  // 2. Filtering by `slotId=slot-target` skips all 105 newer unrecoverable rows
  // in SQL and finds the oldest recoverable binding in 1 query despite 519
  // newer flood bindings in `slot-flood`.
  const filtered = await listRecoverablePage("slotId=slot-target");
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
    const page = await listRecoverablePage(params.toString());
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
  await insertTargetsForBindings([newerMicroId, olderMicroId]);

  const microPage1 = await listRecoverablePage("slotId=slot-micro&limit=1");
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
  const microPage2 = await listRecoverablePage(microPage2Params.toString());
  expect(microPage2.map((item) => item.bindingId)).toEqual([olderMicroId]);
}, 30_000);
