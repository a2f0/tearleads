import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { blobStages, organizationBilling } from "@tearleads/api-shared/schema";
import { MULTIPART_BLOB_STAGE_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import {
  blobObjectBytes,
  uploadBlobObject,
  uploadSignedPart,
} from "../../../test/helpers/blobObjectStore";
import { createBlobStageOwner } from "../../../test/helpers/blobStageOwner";
import {
  completeStageAsBind,
  declaredFirstPart,
  firstPartOf,
  uploadStagePart,
} from "../../../test/helpers/blobStageParts";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import type { SessionEnv } from "../../middleware/session";
import { createRouteApp } from "../../routeApp";
import { initiateMultipartBlobStage } from "../../services/blobs/multipartStage";
import type { ApiServiceRuntime } from "../../services/runtime";
import { sha256Hex } from "../../utils/sha256";

const firstParts = declaredFirstPart(1);

function createAuthenticatedTestApp(
  userId: string,
  runtime: ApiServiceRuntime = createServiceTestRuntime(),
) {
  return createRouteApp({
    requireAuth: createMiddleware<SessionEnv>(async (c, next) => {
      c.set("session", {
        createdAt: Date.now(),
        fingerprint: "test-fingerprint",
        id: "test-session",
        ipAddresses: [],
        lastActiveAt: Date.now(),
        lastActiveIp: null,
        twoFactorRequiredOrganizationIds: [],
        twoFactorVerified: false,
        userId,
      });
      return next();
    }),
    runtime,
  });
}

test.each([
  "not-a-uuid",
  "FD48148F-2BB0-420D-925A-7007D5C1C40F",
  "fd48148f-2bb0-120d-925a-7007d5c1c40f",
])(
  "multipart initiation rejects invalid organization ID %s",
  async (organizationId) => {
    const app = createAuthenticatedTestApp(crypto.randomUUID());
    const response = await app.request("/blobs/stages/multipart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationId,
        byteLength: 1,
        firstParts,
        sha256: "sha256",
      }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid request",
    });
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
  const app = createAuthenticatedTestApp(crypto.randomUUID(), runtime);
  for (const organizationId of [owner.organizationId, crypto.randomUUID()]) {
    const response = await app.request("/blobs/stages/multipart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationId,
        byteLength: 1,
        firstParts,
        sha256: "sha256",
      }),
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Organization access denied",
    });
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
  const app = createAuthenticatedTestApp(userId, runtime);
  const response = await app.request("/blobs/stages/multipart", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      organizationId,
      byteLength: 1,
      firstParts,
      sha256: "sha256",
    }),
  });
  expect(response.status).toBe(409);
  await expect(response.json()).resolves.toEqual({
    error: "Organization is being purged",
  });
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
  const app = createAuthenticatedTestApp(userId, runtime);
  const initiateResponse = await app.request("/blobs/stages/multipart", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      organizationId,
      byteLength: encryptedBytes.byteLength,
      firstParts: firstPartOf(encryptedBytes),
      sha256: sha256Hex(encryptedBytes),
    }),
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
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        byteLength: secondPartBytes.byteLength,
        contentMd5: createHash("md5").update(secondPartBytes).digest("base64"),
        uploadId: initiated.uploadId,
      }),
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
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId: initiated.uploadId }),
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
  await runtime.db
    .update(blobStages)
    .set({ completedAt: null })
    .where(eq(blobStages.id, initiated.stageId));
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
    `organizations/${organizationId}/blob-stages/${initiated.stageId}`,
  );
  const missingObjectResponse = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}`,
  );
  expect(missingObjectResponse.status).toBe(404);
  await expect(missingObjectResponse.json()).resolves.toEqual({
    code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
    error: "Completed multipart object not found",
  });
});

test("multipart status identifies replaceable missing and expired stages", async () => {
  const { userId, organizationId } = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const app = createAuthenticatedTestApp(userId, runtime);
  const initiateStage = async (sha256: string) => {
    const response = await app.request("/blobs/stages/multipart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationId,
        byteLength: 12,
        firstParts: declaredFirstPart(12),
        sha256,
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const missingResponse = await app.request(
    `/blobs/stages/multipart/${crypto.randomUUID()}`,
  );
  expect(missingResponse.status).toBe(404);
  await expect(missingResponse.json()).resolves.toEqual({
    code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
    error: "Blob stage not found",
  });

  const orphaned = await initiateStage("orphaned-stage-sha256");
  await runtime.blobObjectStore.abortMultipartUpload({
    key: `organizations/${organizationId}/blob-stages/${orphaned.stageId}`,
    uploadId: orphaned.uploadId,
  });
  const orphanedResponse = await app.request(
    `/blobs/stages/multipart/${orphaned.stageId}`,
  );
  expect(orphanedResponse.status).toBe(404);
  await expect(orphanedResponse.json()).resolves.toEqual({
    code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
    error: "Multipart upload not found",
  });

  const expired = await initiateStage("expired-stage-sha256");
  await runtime.db
    .update(blobStages)
    .set({ expiresAt: new Date("2000-01-01T00:00:00.000Z") })
    .where(eq(blobStages.id, expired.stageId));

  const expiredResponse = await app.request(
    `/blobs/stages/multipart/${expired.stageId}`,
  );
  expect(expiredResponse.status).toBe(409);
  await expect(expiredResponse.json()).resolves.toEqual({
    code: MULTIPART_BLOB_STAGE_ERROR_CODES.expired,
    error: "Blob stage has expired",
  });
  // Do not leave this expired fixture for the unscoped cleanup service tests.
  await runtime.db.delete(blobStages).where(eq(blobStages.id, expired.stageId));
});

test("multipart status keeps recovered object corruption terminal", async () => {
  const runtime = createServiceTestRuntime();
  const { userId, organizationId } = await createBlobStageOwner();
  const app = createAuthenticatedTestApp(userId, runtime);
  const encryptedBytes = "expected-object";
  const initiated = await initiateMultipartBlobStage(runtime, {
    organizationId,
    byteLength: encryptedBytes.length,
    firstParts: declaredFirstPart(encryptedBytes.length),
    sha256: await sha256Hex(encryptedBytes),
    userId,
  });
  await uploadStagePart(runtime, {
    bytes: blobObjectBytes(encryptedBytes),
    partNumber: 1,
    stageId: initiated.stageId,
    uploadId: initiated.uploadId,
    userId,
  });
  await completeStageAsBind(runtime, { stageId: initiated.stageId, userId });
  await uploadBlobObject(
    runtime.blobObjectStore,
    `organizations/${organizationId}/blob-stages/${initiated.stageId}`,
    "tampered-object",
  );
  await runtime.db
    .update(blobStages)
    .set({ completedAt: null })
    .where(eq(blobStages.id, initiated.stageId));

  const response = await app.request(
    `/blobs/stages/multipart/${initiated.stageId}`,
  );
  expect(response.status).toBe(409);
  await expect(response.json()).resolves.toEqual({
    error: "Blob sha256 does not match multipart upload",
  });
});
