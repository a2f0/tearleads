import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { blobStages, organizationBilling } from "@tearleads/api-shared/schema";
import { MULTIPART_BLOB_STAGE_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  uploadBlobObject,
  uploadSignedPart,
} from "../../../test/helpers/blobs/blobObjectStore";
import { createBlobStageOwner } from "../../../test/helpers/blobs/blobStageOwner";
import {
  completeStageAsBind,
  declaredFirstPart,
  firstPartOf,
} from "../../../test/helpers/blobs/blobStageParts";
import { blobStageStorageKey } from "../../../test/helpers/blobs/maintenanceFixtures";
import {
  clearStageCompletedAt,
  createMultipartRouteApp,
  expectJsonResponse,
  postMultipartStageRoute,
  stageMultipartTextBlob,
} from "../../../test/helpers/blobs/multipartStageFixtures";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { sha256Hex } from "../../utils/sha256";

const firstParts = declaredFirstPart(1);

async function expectMinimalStagePostError(
  app: ReturnType<typeof createMultipartRouteApp>,
  organizationId: string,
  status: number,
  error: string,
) {
  const response = await postMultipartStageRoute(app, {
    byteLength: 1,
    firstParts,
    organizationId,
    sha256: "sha256",
  });
  await expectJsonResponse(response, status, { error });
}

test.each([
  "not-a-uuid",
  "FD48148F-2BB0-420D-925A-7007D5C1C40F",
  "fd48148f-2bb0-120d-925a-7007d5c1c40f",
])(
  "multipart initiation rejects invalid organization ID %s",
  async (organizationId) => {
    const app = createMultipartRouteApp(crypto.randomUUID());
    await expectMinimalStagePostError(
      app,
      organizationId,
      400,
      "Invalid request",
    );
  },
);

test("multipart initiation conceals unknown and inaccessible organizations", async () => {
  const owner = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const createUpload = mock(runtime.blobObjectStore.createMultipartUpload);
  runtime.blobObjectStore = {
    ...runtime.blobObjectStore,
    createMultipartUpload: createUpload,
  };
  const app = createMultipartRouteApp(crypto.randomUUID(), runtime);
  for (const organizationId of [owner.organizationId, crypto.randomUUID()]) {
    await expectMinimalStagePostError(
      app,
      organizationId,
      403,
      "Organization access denied",
    );
  }
  expect(createUpload).not.toHaveBeenCalled();
});

test("multipart initiation rejects an organization being purged", async () => {
  const { userId, organizationId } = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  await runtime.db
    .update(organizationBilling)
    .set({ status: "deleting" })
    .where(eq(organizationBilling.organizationId, organizationId));
  const app = createMultipartRouteApp(userId, runtime);
  await expectMinimalStagePostError(
    app,
    organizationId,
    409,
    "Organization is being purged",
  );
});

test("multipart blob stage routes stage resumable parts that a bind completes", async () => {
  const firstPartByteLength = 5 * 1024 * 1024;
  const secondPartBytes = new TextEncoder().encode("-encrypted-bytes");
  const encryptedBytes = new Uint8Array(
    firstPartByteLength + secondPartBytes.byteLength,
  );
  encryptedBytes.set(new TextEncoder().encode("route-multipart"), 0);
  encryptedBytes.set(secondPartBytes, firstPartByteLength);
  const firstPartBytes = encryptedBytes.subarray(0, firstPartByteLength);
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const app = createMultipartRouteApp(userId, runtime);
  const initiateResponse = await postMultipartStageRoute(app, {
    byteLength: encryptedBytes.byteLength,
    firstParts: firstPartOf(encryptedBytes),
    organizationId,
    sha256: sha256Hex(encryptedBytes),
  });

  expect(initiateResponse.status).toBe(200);
  const initiated = await initiateResponse.json();
  expect(initiated.partUploads).toEqual([
    {
      ...firstPartOf(encryptedBytes)[0],
      source: {
        expiresAt: expect.any(String),
        kind: "signed-url",
        url: expect.any(String),
      },
    },
  ]);

  const firstPart = await uploadSignedPart(
    runtime.blobObjectStore,
    initiated.partUploads[0].source.url,
    firstPartBytes,
  );

  const statusResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}`,
  );
  expect(statusResponse.status).toBe(200);
  await expect(statusResponse.json()).resolves.toMatchObject({
    completed: false,
    uploadedParts: [
      { byteLength: firstPart.byteLength, etag: firstPart.etag, partNumber: 1 },
    ],
  });

  const secondPartAuthResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}/parts/2/upload`,
    {
      body: JSON.stringify({
        byteLength: secondPartBytes.byteLength,
        contentMd5: createHash("md5").update(secondPartBytes).digest("base64"),
        uploadId: initiated.uploadId,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    },
  );
  expect(secondPartAuthResponse.status).toBe(200);
  const secondPartAuth = await secondPartAuthResponse.json();
  await uploadSignedPart(
    runtime.blobObjectStore,
    secondPartAuth.source.url,
    secondPartBytes,
  );

  // There is no completion route: the attachment bind assembles the parts.
  const completeResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}/complete`,
    {
      body: JSON.stringify({ uploadId: initiated.uploadId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    },
  );
  expect(completeResponse.status).toBe(404);
  await completeStageAsBind(runtime, { stageId: initiated.stageId, userId });
  const completedResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}`,
  );
  await expect(completedResponse.json()).resolves.toMatchObject({
    byteLength: initiated.byteLength,
    completed: true,
    sha256: initiated.sha256,
    stageId: initiated.stageId,
  });

  // Simulate S3 consuming the upload before the completedAt update commits.
  // Status must validate the assembled object and converge the database row,
  // not tell the client to abandon valid staged bytes.
  await clearStageCompletedAt(runtime.db, initiated.stageId);
  const completedStatusResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}`,
  );
  expect(completedStatusResponse.status).toBe(200);
  await expect(completedStatusResponse.json()).resolves.toMatchObject({
    completed: true,
    uploadedParts: [],
  });
  const [recoveredStage] = await runtime.db
    .select({ completedAt: blobStages.completedAt })
    .from(blobStages)
    .where(eq(blobStages.id, initiated.stageId));
  expect(recoveredStage?.completedAt).not.toBeNull();

  await runtime.blobObjectStore.deleteObject(
    blobStageStorageKey(organizationId, initiated.stageId),
  );
  await expectJsonResponse(
    await app.request(`/blobs/stages/multipart/${initiated.stageId}`),
    404,
    {
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
      error: "Completed multipart object not found",
    },
  );
});

test("multipart status identifies replaceable missing and expired stages", async () => {
  const { userId, organizationId } = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const app = createMultipartRouteApp(userId, runtime);
  const initiateStage = async (sha256: string) => {
    const response = await postMultipartStageRoute(app, {
      byteLength: 12,
      firstParts: declaredFirstPart(12),
      organizationId,
      sha256,
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  await expectJsonResponse(
    await app.request(`/blobs/stages/multipart/${crypto.randomUUID()}`),
    404,
    {
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
      error: "Blob stage not found",
    },
  );

  const orphaned = await initiateStage("orphaned-stage-sha256");
  await runtime.blobObjectStore.abortMultipartUpload({
    key: blobStageStorageKey(organizationId, orphaned.stageId),
    uploadId: orphaned.uploadId,
  });
  await expectJsonResponse(
    await app.request(`/blobs/stages/multipart/${orphaned.stageId}`),
    404,
    {
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
      error: "Multipart upload not found",
    },
  );

  const expired = await initiateStage("expired-stage-sha256");
  await runtime.db
    .update(blobStages)
    .set({ expiresAt: new Date("2000-01-01T00:00:00.000Z") })
    .where(eq(blobStages.id, expired.stageId));

  await expectJsonResponse(
    await app.request(`/blobs/stages/multipart/${expired.stageId}`),
    409,
    {
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.expired,
      error: "Blob stage has expired",
    },
  );
  // Do not leave this expired fixture for the unscoped cleanup service tests.
  await runtime.db.delete(blobStages).where(eq(blobStages.id, expired.stageId));
});

test("multipart status keeps recovered object corruption terminal", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const app = createMultipartRouteApp(userId, runtime);
  const initiated = await stageMultipartTextBlob(runtime, {
    complete: true,
    encryptedBytes: "expected-object",
    organizationId,
    userId,
  });
  await uploadBlobObject(
    runtime.blobObjectStore,
    initiated.storageKey,
    "tampered-object",
  );
  await clearStageCompletedAt(runtime.db, initiated.stageId);

  await expectJsonResponse(
    await app.request(`/blobs/stages/multipart/${initiated.stageId}`),
    409,
    { error: "Blob sha256 does not match multipart upload" },
  );
});
