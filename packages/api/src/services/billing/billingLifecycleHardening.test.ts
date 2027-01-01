import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobAuditObjects,
  containerMetadataDocuments,
  containers,
  documentManifestObservations,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationGroupTombstones,
  organizationRosterEntries,
  principalStates,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { getSyncBillingTier } from "@tearleads/validators/billing";
import { and, eq, isNull } from "drizzle-orm";
import {
  createStripeSeatSyncFetch,
  readStripeSeatSyncRow,
  seedRegisteredStripeSeatOrg,
} from "../../../test/helpers/billing/stripeSeatSyncFixtures";
import { STRIPE_WEBHOOK_ENV } from "../../../test/helpers/billing/stripeWebhook";
import { registerOrganization } from "../../../test/helpers/organizationPurge";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { runNativePurchaseEligibilityWorkflow } from "../../workflows/billing/nativePurchaseEligibility";
import {
  claimOrganizationForPurge,
  listOrganizationPurgeCandidates,
} from "../../workflows/billing/purge/organizationPurgeCandidates";
import { loadOrganizationRemotePurgeScope } from "../../workflows/billing/purge/organizationPurgeScope";
import {
  runAcquireStripeCheckoutAttemptWorkflow,
  runRequireCheckoutEligibleWorkflow,
} from "../../workflows/billing/stripe/stripeCheckout";
import { listRootOrganizations } from "../../workflows/root/organizations";
import { startOrganizationTrial } from "./organizationBilling";
import { runOrganizationPurgeMaintenance } from "./organizationPurge";
import { runStripeSeatSynchronization } from "./stripeSeatSync";

const SOLO = getSyncBillingTier("solo");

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
    signerDeviceId: "root",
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
  const now = new Date("2026-08-10T00:00:00.000Z");
  const periodStart = new Date("2026-08-01T00:00:00.000Z");
  const periodEnd = new Date("2026-09-01T00:00:00.000Z");
  const {
    organizationId,
    subscriptionId: subId,
    subscriptionItemId: itemId,
  } = await seedRegisteredStripeSeatOrg({
    appliedPaidCapacity: 1,
    appliedRevision: 0,
    billingProviderProductId: "price_sync",
    billingSeatCount: 1,
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredRevision: 1,
    // Due before any row another test left: the sweep below takes only one.
    nextAttemptAt: new Date("1998-01-01T00:00:00.000Z"),
    periodEnd,
    periodStart,
    provider: "revenuecat",
    subscriptionIdPrefix: "sub_canceled_",
    subscriptionItemIdPrefix: "si_canceled_",
  });

  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  const requests: Array<{
    readonly body: string;
    readonly idempotencyKey: string | null;
    readonly url: string;
  }> = [];
  const fetchImpl = createStripeSeatSyncFetch({
    customerId: "cus_canceled",
    organizationId,
    periodEnd,
    periodStart,
    priceId: "price_sync",
    requests,
    status: "canceled",
    subscriptionId: subId,
    subscriptionItemId: itemId,
    unitAmount: 500,
  });
  const summary = await runStripeSeatSynchronization(
    createServiceTestRuntime(),
    { limit: 1, now },
    { stripe: { env: STRIPE_WEBHOOK_ENV, fetchImpl } },
  );
  const loggedError = errorSpy.mock.calls.flat().map(String).join("\n");
  errorSpy.mockRestore();
  expect(summary.failed).toBeGreaterThanOrEqual(1);
  expect(requests).toEqual([]);
  expect(loggedError).toContain(
    "Stripe subscription status canceled is no longer live",
  );
  expect((await readStripeSeatSyncRow(organizationId))?.lastError).toBe(
    "Stripe subscription status canceled is no longer live",
  );
});

test("startOrganizationTrial preserves pendingSeatCount on active orgs and rejects disabled orgs", async () => {
  const runtime = createServiceTestRuntime();
  const { admin, organizationId } = await seedRegisteredStripeSeatOrg({
    appliedPaidCapacity: 5,
    billingProviderProductId: "price_team_5",
    billingSeatCount: 5,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 1,
    periodEnd: new Date("2030-09-01T00:00:00.000Z"),
    periodStart: new Date("2030-08-01T00:00:00.000Z"),
    provider: "revenuecat",
    subscriptionIdPrefix: "sub_trial_",
    subscriptionItemIdPrefix: "si_trial_",
  });

  const activeResponse = await startOrganizationTrial(
    runtime,
    organizationId,
    admin.userId,
  );
  expect(activeResponse.pendingSeatCount).toBe(1);

  await db
    .update(organizationBilling)
    .set({ disabledAt: new Date(), status: "disabled" })
    .where(eq(organizationBilling.organizationId, organizationId));
  await expect(
    startOrganizationTrial(runtime, organizationId, admin.userId),
  ).rejects.toMatchObject({ status: 409 });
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
