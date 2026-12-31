import { expect, test } from "bun:test";
import { blobStages } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  blobObjectBytes,
  readBlobObjectBytes,
  readBlobObjectText,
  uploadBlobObject,
} from "../../../test/helpers/blobs/blobObjectStore";
import {
  completeStageAsBind,
  firstPartOf,
  uploadStagePart,
} from "../../../test/helpers/blobs/blobStageParts";
import {
  clearStageCompletedAt,
  createStageOwnerRuntime,
  expectErrorInstance,
  expireOwnerStages,
  listOwnerStageIds,
  stageMultipartTextBlob,
} from "../../../test/helpers/blobs/multipartStageFixtures";
import { createFakeS3BlobObjectStore } from "../../../test/helpers/fakeS3BlobObjectStore";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { sha256Hex } from "../../utils/sha256";
import {
  cleanupExpiredBlobStages,
  getMultipartBlobStage,
  initiateMultipartBlobStage,
  MultipartBlobStageError,
} from "./multipartStage";

async function setupCompletedTextStage(encryptedBytes: string) {
  const { organizationId, runtime, userId } = await createStageOwnerRuntime();
  const initiated = await stageMultipartTextBlob(runtime, {
    complete: true,
    encryptedBytes,
    organizationId,
    userId,
  });
  return { initiated, organizationId, runtime, userId };
}

test("bind-time completion recovers a pending record whose object was already assembled", async () => {
  const { initiated, runtime, userId } = await setupCompletedTextStage(
    "multipart-recovery-payload",
  );

  // Simulate a crash after object completion but before the row state flip.
  await clearStageCompletedAt(runtime.db, initiated.stageId);

  // A retry must recognize the assembled object and converge to complete.
  await completeStageAsBind(runtime, { stageId: initiated.stageId, userId });

  const [after] = await runtime.db
    .select({ completedAt: blobStages.completedAt })
    .from(blobStages)
    .where(eq(blobStages.id, initiated.stageId));
  expect(after?.completedAt).not.toBeNull();
});

test("bind-time completion recovery fails closed when the surviving object does not match", async () => {
  const { initiated, runtime, userId } = await setupCompletedTextStage(
    "multipart-recovery-original",
  );

  // Replace the surviving object with mismatched bytes and reset the row.
  await uploadBlobObject(
    runtime.blobObjectStore,
    initiated.storageKey,
    "totally-different-bytes",
  );
  await clearStageCompletedAt(runtime.db, initiated.stageId);

  // Recovery must re-validate and reject the mismatched object, not accept it.
  const failure = await expectErrorInstance(
    completeStageAsBind(runtime, { stageId: initiated.stageId, userId }),
    MultipartBlobStageError,
    "multipart blob stage",
  );
  expect(failure.status).toBe(409);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, initiated.storageKey),
  ).toBeNull();
});

test("multipart blob stages upload resumable parts outside Postgres", async () => {
  const { organizationId, runtime, userId } = await createStageOwnerRuntime();
  const firstPartByteLength = 5 * 1024 * 1024;
  const secondPartBytes = blobObjectBytes("-encrypted-payload");
  const encryptedBytes = new Uint8Array(
    firstPartByteLength + secondPartBytes.byteLength,
  );
  encryptedBytes.set(blobObjectBytes("multipart"), 0);
  encryptedBytes.set(secondPartBytes, firstPartByteLength);
  const firstPartBytes = encryptedBytes.subarray(0, firstPartByteLength);
  const initiated = await initiateMultipartBlobStage(runtime, {
    byteLength: encryptedBytes.byteLength,
    firstParts: firstPartOf(encryptedBytes),
    organizationId,
    sha256: sha256Hex(encryptedBytes),
    userId,
  });

  const secondPart = await uploadStagePart(runtime, {
    bytes: secondPartBytes,
    partNumber: 2,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  const resumeStatus = await getMultipartBlobStage(runtime, {
    stageId: initiated.stageId,
    userId,
  });
  expect(resumeStatus.completed).toBe(false);
  expect(resumeStatus.uploadedParts).toEqual([
    { ...secondPart, partNumber: 2 },
  ]);

  await uploadStagePart(runtime, {
    bytes: firstPartBytes,
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  // Binding assembles the parts the store holds, in part order.
  await completeStageAsBind(runtime, { stageId: initiated.stageId, userId });

  const [storedStage] = await runtime.db
    .select({
      completedAt: blobStages.completedAt,
      ownerUserId: blobStages.ownerUserId,
      storageKey: blobStages.storageKey,
      uploadId: blobStages.uploadId,
    })
    .from(blobStages)
    .where(eq(blobStages.id, initiated.stageId))
    .limit(1);
  expect(storedStage?.ownerUserId).toBe(userId);
  expect(storedStage).toMatchObject({ uploadId: initiated.uploadId });
  expect(storedStage?.completedAt).not.toBeNull();
  const storedBytes = storedStage
    ? await readBlobObjectBytes(runtime.blobObjectStore, storedStage.storageKey)
    : null;
  expect(storedBytes).not.toBeNull();
  expect(storedBytes?.byteLength).toBe(encryptedBytes.byteLength);
  expect(storedBytes ? sha256Hex(storedBytes) : null).toBe(
    sha256Hex(encryptedBytes),
  );
});

test("S3 multipart completion rejects and deletes mismatched bytes", async () => {
  const { putSignedPart, store } = createFakeS3BlobObjectStore();
  const { organizationId, runtime, userId } = await createStageOwnerRuntime(
    createServiceTestRuntime(undefined, { blobObjectStore: store }),
  );
  const initiated = await stageMultipartTextBlob(runtime, {
    encryptedBytes: "expected-bytes",
    organizationId,
    putSignedPart,
    uploadedBytes: "tampered-bytes",
    userId,
  });

  const error = await expectErrorInstance(
    completeStageAsBind(runtime, { stageId: initiated.stageId, userId }),
    MultipartBlobStageError,
    "multipart blob stage",
  );

  expect(error.status).toBe(409);
  expect(error.message).toBe("Blob sha256 does not match multipart upload");
  await expect(
    readBlobObjectText(runtime.blobObjectStore, initiated.storageKey),
  ).resolves.toBeNull();
});

test("multipart blob stages upload parts through signed memory URLs", async () => {
  const { initiated, runtime, userId } = await setupCompletedTextStage(
    "streamed-multipart-part",
  );
  const status = await getMultipartBlobStage(runtime, {
    stageId: initiated.stageId,
    userId,
  });
  expect(status).toMatchObject({ completed: true, sha256: initiated.sha256 });
});

test("expired blob stage cleanup aborts pending multipart uploads and deletes completed objects", async () => {
  const { organizationId, runtime, userId } = await createStageOwnerRuntime();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const pending = await stageMultipartTextBlob(runtime, {
    encryptedBytes: "pending-expired-bytes",
    organizationId,
    uploadedBytes: "pending",
    userId,
  });
  const completed = await stageMultipartTextBlob(runtime, {
    complete: true,
    encryptedBytes: "completed-expired-bytes",
    organizationId,
    userId,
  });
  await expireOwnerStages(runtime.db, userId, expiredAt);

  const result = await cleanupExpiredBlobStages(runtime, { now: expiredAt });
  expect(result).toEqual({
    abortedMultipartUploads: 1,
    deletedMultipartObjects: 1,
    deletedStages: 2,
    failedStages: 0,
    failures: [],
    scannedStages: 2,
  });
  await expect(
    runtime.blobObjectStore.createMultipartUpload({ key: pending.storageKey }),
  ).resolves.toHaveProperty("uploadId");
  await expect(
    readBlobObjectText(runtime.blobObjectStore, completed.storageKey),
  ).resolves.toBeNull();
  expect(await listOwnerStageIds(runtime.db, userId)).toEqual([]);
});

test("expired blob stage cleanup continues after object store cleanup failures", async () => {
  const {
    organizationId,
    runtime: baseRuntime,
    userId,
  } = await createStageOwnerRuntime();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const pending = await stageMultipartTextBlob(baseRuntime, {
    encryptedBytes: "pending-failure-bytes",
    organizationId,
    upload: false,
    userId,
  });
  const completed = await stageMultipartTextBlob(baseRuntime, {
    complete: true,
    encryptedBytes: "completed-after-failure",
    organizationId,
    userId,
  });
  await expireOwnerStages(baseRuntime.db, userId, expiredAt);
  const runtime: typeof baseRuntime = {
    ...baseRuntime,
    blobObjectStore: {
      ...baseRuntime.blobObjectStore,
      abortMultipartUpload: async (input) => {
        if (input.key === pending.storageKey) {
          throw new Error("Simulated abort failure");
        }
        return baseRuntime.blobObjectStore.abortMultipartUpload(input);
      },
    },
  };

  const result = await cleanupExpiredBlobStages(runtime, { now: expiredAt });

  expect(result).toEqual({
    abortedMultipartUploads: 0,
    deletedMultipartObjects: 1,
    deletedStages: 1,
    failedStages: 1,
    failures: [expect.objectContaining({ message: "Simulated abort failure" })],
    scannedStages: 2,
  });
  await expect(
    readBlobObjectText(runtime.blobObjectStore, completed.storageKey),
  ).resolves.toBeNull();
  expect(await listOwnerStageIds(runtime.db, userId)).toEqual([
    pending.stageId,
  ]);
  await runtime.db.delete(blobStages).where(eq(blobStages.id, pending.stageId));
});

test("expired blob stage cleanup respects its batch limit", async () => {
  const { organizationId, runtime, userId } = await createStageOwnerRuntime();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const [first, second] = await Promise.all(
    ["first-expired", "second-expired"].map((encryptedBytes) =>
      stageMultipartTextBlob(runtime, {
        encryptedBytes,
        organizationId,
        upload: false,
        userId,
      }),
    ),
  );
  if (!first || !second) {
    throw new Error("Expected two expired blob stages");
  }
  await expireOwnerStages(runtime.db, userId, expiredAt);

  const result = await cleanupExpiredBlobStages(runtime, {
    limit: 1,
    now: expiredAt,
  });

  expect(result.scannedStages).toBe(1);
  expect(result.deletedStages).toBe(1);
  const remainingStageIds = await listOwnerStageIds(runtime.db, userId);
  expect(remainingStageIds).toHaveLength(1);
  const [remainingStageId] = remainingStageIds;
  if (!remainingStageId) {
    throw new Error("Expected one remaining expired blob stage");
  }
  expect([first.stageId, second.stageId]).toContain(remainingStageId);
});
