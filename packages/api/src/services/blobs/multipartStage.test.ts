import { expect, test } from "bun:test";
import { blobStages } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  blobObjectBytes,
  readBlobObjectBytes,
  readBlobObjectText,
  uploadBlobObject,
} from "../../../test/helpers/blobObjectStore";
import { createBlobStageOwner } from "../../../test/helpers/blobStageOwner";
import {
  completeStageAsBind,
  declaredFirstPart,
  firstPartOf,
  uploadSignedStagePart,
  uploadStagePart,
} from "../../../test/helpers/blobStageParts";
import { createFakeS3BlobObjectStore } from "../../../test/helpers/fakeS3BlobObjectStore";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { sha256Hex } from "../../utils/sha256";
import type { ApiServiceRuntime } from "../runtime";
import {
  cleanupExpiredBlobStages,
  getMultipartBlobStage,
  initiateMultipartBlobStage,
  MultipartBlobStageError,
} from "./multipartStage";

async function createMultipartPartInput(encryptedBytes: string) {
  return {
    byteLength: new TextEncoder().encode(encryptedBytes).byteLength,
    sha256: await sha256Hex(encryptedBytes),
  };
}

async function createMultipartStageInput(encryptedBytes: string) {
  const input = await createMultipartPartInput(encryptedBytes);
  return { ...input, firstParts: declaredFirstPart(input.byteLength) };
}

async function uploadTextPart(
  runtime: ApiServiceRuntime,
  input: {
    readonly encryptedBytes: string;
    readonly partNumber: number;
    readonly stageId: string;
    readonly uploadId: string;
    readonly userId: string;
  },
) {
  const uploaded = await uploadStagePart(runtime, {
    bytes: blobObjectBytes(input.encryptedBytes),
    partNumber: input.partNumber,
    stageId: input.stageId,
    uploadId: input.uploadId,
    userId: input.userId,
  });
  return {
    part: { ...uploaded, partNumber: input.partNumber },
    stageId: input.stageId,
    uploadId: input.uploadId,
  };
}

async function expectMultipartBlobStageError(
  promise: Promise<unknown>,
): Promise<MultipartBlobStageError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MultipartBlobStageError);
    return error as MultipartBlobStageError;
  }

  throw new Error("Expected multipart blob stage to fail");
}

test("bind-time completion recovers a pending record whose object was already assembled", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const encryptedBytes = "multipart-recovery-payload";
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput(encryptedBytes)),
    userId,
  });
  await uploadTextPart(runtime, {
    encryptedBytes,
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  const completeArgs = { stageId: initiated.stageId, userId };

  // First completion assembles the object and flips the record to complete.
  await completeStageAsBind(runtime, completeArgs);

  // Simulate a crash after object completion but before the row state flip.
  await runtime.db
    .update(blobStages)
    .set({ completedAt: null })
    .where(eq(blobStages.id, initiated.stageId));

  // A retry must recognize the assembled object and converge to complete.
  await completeStageAsBind(runtime, completeArgs);

  const [after] = await runtime.db
    .select({ completedAt: blobStages.completedAt })
    .from(blobStages)
    .where(eq(blobStages.id, initiated.stageId));
  expect(after?.completedAt).not.toBeNull();
});

test("bind-time completion recovery fails closed when the surviving object does not match", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const encryptedBytes = "multipart-recovery-original";
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput(encryptedBytes)),
    userId,
  });
  await uploadTextPart(runtime, {
    encryptedBytes,
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  const completeArgs = { stageId: initiated.stageId, userId };
  await completeStageAsBind(runtime, completeArgs);

  // Replace the surviving object with mismatched bytes and reset the row.
  const [row] = await runtime.db
    .select({ storageKey: blobStages.storageKey })
    .from(blobStages)
    .where(eq(blobStages.id, initiated.stageId));
  if (!row) {
    throw new Error("Expected a multipart stage row");
  }
  const mismatchedBytes = "totally-different-bytes";
  await uploadBlobObject(
    runtime.blobObjectStore,
    row.storageKey,
    mismatchedBytes,
  );
  await runtime.db
    .update(blobStages)
    .set({ completedAt: null })
    .where(eq(blobStages.id, initiated.stageId));

  // Recovery must re-validate and reject the mismatched object, not accept it.
  const failure = await expectMultipartBlobStageError(
    completeStageAsBind(runtime, completeArgs),
  );
  expect(failure.status).toBe(409);
  expect(
    await readBlobObjectText(runtime.blobObjectStore, row.storageKey),
  ).toBeNull();
});

test("multipart blob stages upload resumable parts outside Postgres", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const firstPartByteLength = 5 * 1024 * 1024;
  const secondPartBytes = blobObjectBytes("-encrypted-payload");
  const encryptedBytes = new Uint8Array(
    firstPartByteLength + secondPartBytes.byteLength,
  );
  encryptedBytes.set(blobObjectBytes("multipart"), 0);
  encryptedBytes.set(secondPartBytes, firstPartByteLength);
  const firstPartBytes = encryptedBytes.subarray(0, firstPartByteLength);
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    byteLength: encryptedBytes.byteLength,
    firstParts: firstPartOf(encryptedBytes),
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
  expect(storedStage).toMatchObject({
    uploadId: initiated.uploadId,
  });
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
  const runtime = createServiceTestRuntime(undefined, {
    blobObjectStore: store,
  });
  const { userId, organizationId } = await createBlobStageOwner();
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput("expected-bytes")),
    userId,
  });
  await uploadSignedStagePart(runtime, putSignedPart, {
    bytes: blobObjectBytes("tampered-bytes"),
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });

  const error = await expectMultipartBlobStageError(
    completeStageAsBind(runtime, { stageId: initiated.stageId, userId }),
  );

  expect(error.status).toBe(409);
  expect(error.message).toBe("Blob sha256 does not match multipart upload");
  await expect(
    readBlobObjectText(
      runtime.blobObjectStore,
      `organizations/${organizationId}/blob-stages/${initiated.stageId}`,
    ),
  ).resolves.toBeNull();
});

test("multipart blob stages upload parts through signed memory URLs", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const encryptedBytes = "streamed-multipart-part";
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput(encryptedBytes)),
    userId,
  });

  await uploadTextPart(runtime, {
    encryptedBytes,
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  await completeStageAsBind(runtime, { stageId: initiated.stageId, userId });
  const status = await getMultipartBlobStage(runtime, {
    stageId: initiated.stageId,
    userId,
  });
  expect(status).toMatchObject({ completed: true, sha256: initiated.sha256 });
});

test("expired blob stage cleanup aborts pending multipart uploads and deletes completed objects", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const pending = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput("pending-expired-bytes")),
    userId,
  });
  await uploadTextPart(runtime, {
    encryptedBytes: "pending",
    partNumber: 1,
    stageId: pending.stageId,
    uploadId: pending.uploadId,
    userId,
  });
  const completed = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput("completed-expired-bytes")),
    userId,
  });
  await uploadTextPart(runtime, {
    encryptedBytes: "completed-expired-bytes",
    partNumber: 1,
    stageId: completed.stageId,
    uploadId: completed.uploadId,
    userId,
  });
  await completeStageAsBind(runtime, { stageId: completed.stageId, userId });
  await runtime.db
    .update(blobStages)
    .set({ expiresAt: expiredAt })
    .where(eq(blobStages.ownerUserId, userId));

  const result = await cleanupExpiredBlobStages(runtime, {
    now: expiredAt,
  });
  expect(result).toEqual({
    abortedMultipartUploads: 1,
    deletedMultipartObjects: 1,
    deletedStages: 2,
    failedStages: 0,
    failures: [],
    scannedStages: 2,
  });
  await expect(
    runtime.blobObjectStore.createMultipartUpload({
      key: `organizations/${organizationId}/blob-stages/${pending.stageId}`,
    }),
  ).resolves.toHaveProperty("uploadId");
  await expect(
    readBlobObjectText(
      runtime.blobObjectStore,
      `organizations/${organizationId}/blob-stages/${completed.stageId}`,
    ),
  ).resolves.toBeNull();

  const remainingStages = await runtime.db
    .select({ id: blobStages.id })
    .from(blobStages)
    .where(eq(blobStages.ownerUserId, userId));
  expect(remainingStages).toEqual([]);
});

test("expired blob stage cleanup continues after object store cleanup failures", async () => {
  const baseRuntime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const pending = await initiateMultipartBlobStage(baseRuntime, {
    organizationId,
    ...(await createMultipartStageInput("pending-failure-bytes")),
    userId,
  });
  const completed = await initiateMultipartBlobStage(baseRuntime, {
    organizationId,
    ...(await createMultipartStageInput("completed-after-failure")),
    userId,
  });
  await uploadTextPart(baseRuntime, {
    encryptedBytes: "completed-after-failure",
    partNumber: 1,
    stageId: completed.stageId,
    uploadId: completed.uploadId,
    userId,
  });
  await completeStageAsBind(baseRuntime, {
    stageId: completed.stageId,
    userId,
  });
  await baseRuntime.db
    .update(blobStages)
    .set({ expiresAt: expiredAt })
    .where(eq(blobStages.ownerUserId, userId));
  const runtime: typeof baseRuntime = {
    ...baseRuntime,
    blobObjectStore: {
      ...baseRuntime.blobObjectStore,
      abortMultipartUpload: async (input) => {
        if (
          input.key ===
          `organizations/${organizationId}/blob-stages/${pending.stageId}`
        ) {
          throw new Error("Simulated abort failure");
        }

        return baseRuntime.blobObjectStore.abortMultipartUpload(input);
      },
    },
  };

  const result = await cleanupExpiredBlobStages(runtime, {
    now: expiredAt,
  });

  expect(result).toEqual({
    abortedMultipartUploads: 0,
    deletedMultipartObjects: 1,
    deletedStages: 1,
    failedStages: 1,
    failures: [expect.objectContaining({ message: "Simulated abort failure" })],
    scannedStages: 2,
  });
  await expect(
    readBlobObjectText(
      runtime.blobObjectStore,
      `organizations/${organizationId}/blob-stages/${completed.stageId}`,
    ),
  ).resolves.toBeNull();
  const remainingStageIds = (
    await runtime.db
      .select({ id: blobStages.id })
      .from(blobStages)
      .where(eq(blobStages.ownerUserId, userId))
  ).map((stage) => stage.id);
  expect(remainingStageIds).toEqual([pending.stageId]);
  await runtime.db.delete(blobStages).where(eq(blobStages.id, pending.stageId));
});

test("expired blob stage cleanup respects its batch limit", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  const first = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput("first-expired")),
    userId,
  });
  const second = await initiateMultipartBlobStage(runtime, {
    organizationId,
    ...(await createMultipartStageInput("second-expired")),
    userId,
  });
  await runtime.db
    .update(blobStages)
    .set({ expiresAt: expiredAt })
    .where(eq(blobStages.ownerUserId, userId));

  const result = await cleanupExpiredBlobStages(runtime, {
    limit: 1,
    now: expiredAt,
  });

  expect(result.scannedStages).toBe(1);
  expect(result.deletedStages).toBe(1);
  const remainingStageIds = (
    await runtime.db
      .select({ id: blobStages.id })
      .from(blobStages)
      .where(eq(blobStages.ownerUserId, userId))
  ).map((stage) => stage.id);
  expect(remainingStageIds).toHaveLength(1);
  const [remainingStageId] = remainingStageIds;
  if (!remainingStageId) {
    throw new Error("Expected one remaining expired blob stage");
  }
  expect([first.stageId, second.stageId]).toContain(remainingStageId);
});
