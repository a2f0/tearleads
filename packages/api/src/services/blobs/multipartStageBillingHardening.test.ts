import { expect, mock, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobStages } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { createBlobStageOwner } from "../../../test/helpers/blobs/blobStageOwner";
import { declaredFirstPart } from "../../../test/helpers/blobs/blobStageParts";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import type { SessionEnv } from "../../middleware/session";
import { createRouteApp } from "../../routeApp";
import { MAX_OPEN_BLOB_STAGES_PER_USER } from "../../workflows/blobs/stageOrganizationAccess";
import type { ApiServiceRuntime } from "../runtime";
import { runBlobMaintenance } from "./blobMaintenance";
import { initiateMultipartBlobStage } from "./multipartStage";

function createAuthedApp(userId: string, runtime: ApiServiceRuntime) {
  return createRouteApp({
    requireAuth: createMiddleware<SessionEnv>(async (c, next) => {
      c.set("session", {
        createdAt: Date.now(),
        deviceId: null,
        fingerprint: "test-fp",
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

test("multipart blob staging enforces billing entitlement on initiation and resume, plus per-user open stage quota", async () => {
  const owner = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const app = createAuthedApp(owner.userId, runtime);

  const first = await initiateMultipartBlobStage(runtime, {
    ...owner,
    byteLength: 10,
    firstParts: declaredFirstPart(10),
    sha256: "a".repeat(64),
  });

  // Once billing becomes local/unpaid, initiation, status, and part auth all return 402.
  await setTestOrganizationBillingLocal(owner.organizationId);
  const initUnpaid = await app.request("/blobs/stages/multipart", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      byteLength: 10,
      firstParts: declaredFirstPart(10),
      organizationId: owner.organizationId,
      sha256: "a".repeat(64),
    }),
  });
  expect(initUnpaid.status).toBe(402);

  const statusUnpaid = await app.request(
    `/blobs/stages/multipart/${first.stageId}`,
    { method: "GET" },
  );
  expect(statusUnpaid.status).toBe(402);

  const authPartUnpaid = await app.request(
    `/blobs/stages/multipart/${first.stageId}/parts/1/upload`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        byteLength: 10,
        contentMd5: "AAAAAAAAAAAAAAAAAAAAAA==",
        uploadId: first.uploadId,
      }),
    },
  );
  expect(authPartUnpaid.status).toBe(402);

  // Per-user open stage quota caps open stages at MAX_OPEN_BLOB_STAGES_PER_USER.
  const quotaOwner = await createBlobStageOwner();
  const quotaRuntime = createServiceTestRuntime();
  const createUpload = mock(quotaRuntime.blobObjectStore.createMultipartUpload);
  quotaRuntime.blobObjectStore = {
    ...quotaRuntime.blobObjectStore,
    createMultipartUpload: createUpload,
  };
  for (let i = 0; i < MAX_OPEN_BLOB_STAGES_PER_USER; i += 1) {
    await initiateMultipartBlobStage(quotaRuntime, {
      ...quotaOwner,
      byteLength: 1,
      firstParts: declaredFirstPart(1),
      sha256: "b".repeat(64),
    });
  }
  const callsBeforeOverflow = createUpload.mock.calls.length;
  await expect(
    initiateMultipartBlobStage(quotaRuntime, {
      ...quotaOwner,
      byteLength: 1,
      firstParts: declaredFirstPart(1),
      sha256: "b".repeat(64),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(createUpload.mock.calls.length).toBe(callsBeforeOverflow);

  await db
    .delete(blobStages)
    .where(eq(blobStages.ownerUserId, quotaOwner.userId));
  await db.delete(blobStages).where(eq(blobStages.ownerUserId, owner.userId));
});

test("runBlobMaintenance drains multiple batches of expired stages", async () => {
  const owner = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const past = new Date("2000-01-01T00:00:00.000Z");
  for (let i = 0; i < 5; i += 1) {
    const id = crypto.randomUUID();
    const key = `organizations/${owner.organizationId}/blob-stages/${id}`;
    const { uploadId } = await runtime.blobObjectStore.createMultipartUpload({
      key,
    });
    await db.insert(blobStages).values({
      byteLength: 1,
      expiresAt: past,
      id,
      organizationId: owner.organizationId,
      ownerUserId: owner.userId,
      sha256: "c".repeat(64),
      storageKey: key,
      uploadId,
    });
  }
  const summary = await runBlobMaintenance(runtime, {
    dereferencedBlobs: { blobIds: [] },
    expiredStages: {
      limit: 2,
      now: new Date("2000-01-02T00:00:00.000Z"),
      organizationId: owner.organizationId,
    },
  });
  expect(summary.expiredStages.deletedStages).toBe(5);
  expect(summary.expiredStages.failedStages).toBe(0);
});
