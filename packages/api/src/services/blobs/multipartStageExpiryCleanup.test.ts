import { expect, test } from "bun:test";
import { blobStages } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { readBlobObjectText } from "../../../test/helpers/blobs/blobObjectStore";
import { createBlobStageOwner } from "../../../test/helpers/blobs/blobStageOwner";
import { stageMultipartTextBlob } from "../../../test/helpers/blobs/multipartStageFixtures";
import { createFakeS3BlobObjectStore } from "../../../test/helpers/fakeS3BlobObjectStore";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { cleanupExpiredBlobStages } from "./multipartStage";

test("expired stage cleanup deletes an object assembled after the stage was read as pending", async () => {
  const { putSignedPart, store } = createFakeS3BlobObjectStore();
  const runtime = createServiceTestRuntime(undefined, {
    blobObjectStore: store,
  });
  const { userId, organizationId } = await createBlobStageOwner();
  const initiated = await stageMultipartTextBlob(runtime, {
    complete: true,
    encryptedBytes: "assembled-before-the-row-flip",
    organizationId,
    putSignedPart,
    userId,
  });

  // A bind that assembled the object but stopped before flipping the row
  // leaves a consumed upload behind a stage that still reads as pending.
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  await runtime.db
    .update(blobStages)
    .set({ completedAt: null, expiresAt: expiredAt })
    .where(eq(blobStages.id, initiated.stageId));

  const result = await cleanupExpiredBlobStages(runtime, {
    now: expiredAt,
    organizationId,
  });

  expect(result).toMatchObject({ deletedStages: 1, failedStages: 0 });
  await expect(
    readBlobObjectText(runtime.blobObjectStore, initiated.storageKey),
  ).resolves.toBeNull();
});
