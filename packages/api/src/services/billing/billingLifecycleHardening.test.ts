import { expect, mock, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobAuditObjects,
  blobStages,
  containerMetadataDocuments,
  containers,
  documentManifestObservations,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingStripeSeats,
  organizationGroupTombstones,
  organizationRosterEntries,
  principalStates,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { getSyncBillingTier } from "@tearleads/validators/billing";
import { and, eq, isNull } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { createBlobStageOwner } from "../../../test/helpers/blobStageOwner";
import { declaredFirstPart } from "../../../test/helpers/blobStageParts";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerOrganization } from "../../../test/helpers/organizationPurge";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { activeStripePrice } from "../../../test/helpers/stripeCatalog";
import { STRIPE_WEBHOOK_ENV } from "../../../test/helpers/stripeWebhook";
import { workersFetch } from "../../../test/helpers/workersFetch";
import type { SessionEnv } from "../../middleware/session";
import { createRouteApp } from "../../routeApp";
import { runNativePurchaseEligibilityWorkflow } from "../../workflows/billing/nativePurchaseEligibility";
import {
  claimOrganizationForPurge,
  listOrganizationPurgeCandidates,
} from "../../workflows/billing/organizationPurgeCandidates";
import { loadOrganizationRemotePurgeScope } from "../../workflows/billing/organizationPurgeScope";
import {
  runAcquireStripeCheckoutAttemptWorkflow,
  runRequireCheckoutEligibleWorkflow,
} from "../../workflows/billing/stripeCheckout";
import { MAX_OPEN_BLOB_STAGES_PER_USER } from "../../workflows/blobs/stageOrganizationAccess";
import { listRootOrganizations } from "../../workflows/root/organizations";
import { runBlobMaintenance } from "../blobs/blobMaintenance";
import { initiateMultipartBlobStage } from "../blobs/multipartStage";
import type { ApiServiceRuntime } from "../runtime";
import { runOrganizationPurgeMaintenance } from "./organizationPurge";
import { runStripeSeatSynchronization } from "./stripeSeatSync";

const SOLO = getSyncBillingTier("solo");

function createAuthedApp(userId: string, runtime: ApiServiceRuntime) {
  return createRouteApp({
    requireAuth: createMiddleware<SessionEnv>(async (c, next) => {
      c.set("session", {
        createdAt: Date.now(),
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

test("checkout and native eligibility refuse purge-due organizations, while active attempts defer purge", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const now = new Date("2030-05-01T12:00:00.000Z");
  const purgeAfter = new Date("2030-05-01T12:00:00.000Z");
  await db
    .update(organizationBilling)
    .set({
      disabledAt: new Date("2030-04-01T12:00:00.000Z"),
      purgeAfter,
      status: "disabled",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  // Once purgeAfter <= now, no new Stripe checkout or native purchase may start.
  await expect(
    runRequireCheckoutEligibleWorkflow(
      db,
      organizationId,
      admin.userId,
      "checkout",
      now,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runRequireCheckoutEligibleWorkflow(
      db,
      organizationId,
      admin.userId,
      "plans",
      now,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runAcquireStripeCheckoutAttemptWorkflow(
      db,
      organizationId,
      admin.userId,
      "inline",
      { now, plan: SOLO },
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      organizationId,
      admin.userId,
      "app_store",
      { now },
    ),
  ).toEqual({ eligible: false, reason: "terminal_organization" });

  // An attempt started BEFORE purgeAfter defers purge until the attempt expires.
  const beforePurge = new Date(purgeAfter.getTime() - 60_000);
  const attempt = await runAcquireStripeCheckoutAttemptWorkflow(
    db,
    organizationId,
    admin.userId,
    "hosted",
    { now: beforePurge, plan: SOLO },
  );
  expect(
    await listOrganizationPurgeCandidates(db, { limit: 25, now }),
  ).not.toContain(organizationId);
  expect(
    await claimOrganizationForPurge(db, organizationId, now),
  ).toBeUndefined();

  // After the checkout attempt expires, purge may claim the organization.
  const afterAttemptExpiry = new Date(attempt.expiresAt.getTime() + 1_000);
  const claim = await claimOrganizationForPurge(
    db,
    organizationId,
    afterAttemptExpiry,
  );
  expect(claim?.organizationId).toBe(organizationId);
});

test("multipart blob staging enforces billing entitlement on initiation and resume, plus per-user open stage quota", async () => {
  const owner = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const app = createAuthedApp(owner.userId, runtime);

  // An active/trialing org can initiate a stage.
  const first = await initiateMultipartBlobStage(runtime, {
    ...owner,
    byteLength: 10,
    firstParts: declaredFirstPart(10),
    sha256: "a".repeat(64),
  });

  // Once billing becomes local/unpaid, initiation, status, part auth, and part upload all return 402.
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

  // Clean up test stages.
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

test("organization purge cleans up seats, 2FA/leave flags, tombstoned groups, freed observations, and skips deleted audit objects", async () => {
  const organizationId = await registerOrganization();
  const now = new Date("2099-09-01T12:00:00.000Z");
  const tombstonedGroupId = crypto.randomUUID();
  const freedOnlyDocId = crypto.randomUUID();
  const deletedAuditBlobId = crypto.randomUUID();
  const userId = crypto.randomUUID();

  await db
    .update(organizationRosterEntries)
    .set({ leaveRequest: '{"sig":"x"}', twoFactorRequired: true })
    .where(eq(organizationRosterEntries.organizationId, organizationId));
  await db.insert(organizationBillingSeatAssignments).values({
    assignedAt: new Date("2099-08-01T00:00:00.000Z"),
    assignmentSourceId: "purge-seat-test",
    assignmentSourceType: "billing_transition",
    organizationId,
    userId,
  });
  await db
    .insert(organizationGroupTombstones)
    .values({ groupId: tombstonedGroupId, organizationId });
  await db.insert(principalStates).values({
    containerGrants: [],
    encapsulationPublicKey: "pub",
    grantCount: 0,
    grantRoot: "g",
    keyEpoch: 1,
    keyFingerprint: "kfp",
    memberCount: 0,
    memberEnvelopesRoot: "me",
    membershipMode: "projection",
    membershipRoot: "m",
    payloadCiphertextHash: "p",
    prevStateHash: null,
    principalId: tombstonedGroupId,
    principalType: "group",
    projectionRoot: "pr",
    signature: "sig",
    signedAt: now,
    signerUserId: userId,
    signerUserKeyFingerprint: "fp",
    stateHash: `state-${tombstonedGroupId}`,
    version: 1,
  });
  const [rootContainer] = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.organizationId, organizationId))
    .limit(1);
  if (!rootContainer) throw new Error("expected root container");
  const childContainerId = crypto.randomUUID();
  await db.insert(containers).values({
    depth: 1,
    id: childContainerId,
    organizationId,
    parentId: rootContainer.id,
  });
  await db.insert(containerMetadataDocuments).values({
    containerId: childContainerId,
    documentId: freedOnlyDocId,
  });
  await db.insert(documentManifestObservations).values({
    documentId: freedOnlyDocId,
    manifestHash: `manifest-${freedOnlyDocId}`,
    userId,
  });
  await db.insert(blobAuditObjects).values({
    blobId: deletedAuditBlobId,
    byteLength: 10,
    historicalBytesRetained: false,
    liveStorageKey: null,
    objectDeletedAt: new Date("2099-08-01T00:00:00.000Z"),
    organizationId,
    retentionMode: "live_only",
    sha256: "d".repeat(64),
  });
  await db
    .update(organizationBilling)
    .set({
      disabledAt: new Date(now.getTime() - 2_000),
      purgeAfter: new Date(now.getTime() - 1_000),
      seatCount: 3,
      seatPeriodKey: "period-1",
      status: "disabled",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  const scope = await loadOrganizationRemotePurgeScope({
    executor: db,
    organizationId,
  });
  expect(scope.blobIds).not.toContain(deletedAuditBlobId);

  const summary = await runOrganizationPurgeMaintenance(
    createServiceTestRuntime(),
    { now, organizationIds: [organizationId] },
  );
  expect(summary).toEqual({ claimed: 1, failed: 0, purged: 1 });

  const [billing] = await db
    .select({
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(billing).toEqual({
    seatCount: 0,
    seatPeriodKey: null,
    status: "purged",
  });
  const openSeats = await db
    .select()
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  expect(openSeats).toEqual([]);
  const roster = await db
    .select({
      leaveRequest: organizationRosterEntries.leaveRequest,
      twoFactorRequired: organizationRosterEntries.twoFactorRequired,
    })
    .from(organizationRosterEntries)
    .where(eq(organizationRosterEntries.organizationId, organizationId));
  expect(
    roster.every((r) => !r.twoFactorRequired && r.leaveRequest === null),
  ).toBe(true);
  expect(
    await db
      .select()
      .from(principalStates)
      .where(eq(principalStates.principalId, tombstonedGroupId)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(documentManifestObservations)
      .where(eq(documentManifestObservations.documentId, freedOnlyDocId)),
  ).toEqual([]);
});

test("stripe seat sync fails and alerts when Stripe subscription is canceled", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const now = new Date("2026-08-10T00:00:00.000Z");
  const subId = `sub_canceled_${crypto.randomUUID()}`;
  const itemId = `si_canceled_${crypto.randomUUID()}`;
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date("2026-09-01T00:00:00.000Z"),
      currentPeriodStartsAt: new Date("2026-08-01T00:00:00.000Z"),
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "price_sync",
      providerSubscriptionId: itemId,
      seatCount: 1,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    appliedPaidCapacity: 1,
    appliedRevision: 0,
    billingPeriodEndsAt: new Date("2026-09-01T00:00:00.000Z"),
    billingPeriodStartsAt: new Date("2026-08-01T00:00:00.000Z"),
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredRevision: 1,
    nextAttemptAt: new Date("2026-08-09T00:00:00.000Z"),
    organizationId,
    priceId: "price_sync",
    subscriptionId: subId,
    subscriptionItemId: itemId,
  });

  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  const fetchImpl = workersFetch(async (request) => {
    const url = new URL(String(request));
    if (url.pathname === `/v1/subscriptions/${subId}`) {
      return Response.json({
        current_period_end: Math.floor(
          new Date("2026-09-01T00:00:00.000Z").getTime() / 1_000,
        ),
        current_period_start: Math.floor(
          new Date("2026-08-01T00:00:00.000Z").getTime() / 1_000,
        ),
        customer: "cus_canceled",
        id: subId,
        items: {
          data: [
            {
              id: itemId,
              price: activeStripePrice("price_sync", 500),
              quantity: 1,
            },
          ],
        },
        metadata: { orgId: organizationId },
        status: "canceled",
      });
    }
    throw new Error(`Unexpected Stripe call ${url.pathname}`);
  });
  const summary = await runStripeSeatSynchronization(
    createServiceTestRuntime(),
    { limit: 1, now },
    { stripe: { env: STRIPE_WEBHOOK_ENV, fetchImpl } },
  );
  errorSpy.mockRestore();
  expect(summary.failed).toBeGreaterThanOrEqual(1);
});

test("listRootOrganizations matches exact UUIDs and short-circuits non-UUID searches", async () => {
  const organizationId = await registerOrganization();
  const matched = await listRootOrganizations(db, {
    limit: 10,
    search: organizationId.toUpperCase(),
  });
  expect(matched.organizations.map((org) => org.organizationId)).toEqual([
    organizationId,
  ]);
  const nonUuid = await listRootOrganizations(db, {
    limit: 10,
    search: "not-a-uuid",
  });
  expect(nonUuid).toEqual({ nextAfterId: null, organizations: [] });
});
