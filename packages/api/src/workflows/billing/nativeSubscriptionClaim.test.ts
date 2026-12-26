import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizations,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import { updateOrganizationBillingRow } from "../../../test/helpers/billing/billingRouteFixtures";
import {
  readOrganizationBillingColumns,
  registerBuyerWithPersonalOrg,
  seedNativeSubscriptionBinding,
} from "../../../test/helpers/billing/revenuecatWorkflowFixtures";
import {
  buildNativeClaimSubscription,
  claimNativeSubscription,
} from "../../../test/helpers/billing/stripeWorkflowFixtures";
import { readOpenSeatAssignmentUserIds } from "../../../test/helpers/billingWorkflowFixtures";
import { runNativePurchaseEligibilityWorkflow } from "./nativePurchaseEligibility";
import { runGetOrganizationBillingHistoryWorkflow } from "./organizationBillingHistoryAccess";

async function registerPersonalOrg() {
  const { personalOrganizationId, user } = await registerBuyerWithPersonalOrg();
  return { organizationId: personalOrganizationId, user };
}

test("atomically moves a native subscription between organizations", async () => {
  const previous = await registerPersonalOrg();
  const destination = await registerPersonalOrg();
  const nativeSubscription = buildNativeClaimSubscription(
    `GPA.${crypto.randomUUID()}`,
  );
  await updateOrganizationBillingRow(destination.organizationId, {
    trialExpiryAttemptCount: 3,
    trialExpiryLastError: "transient trial expiry failure",
    trialExpiryNextAttemptAt: new Date("2030-01-01T00:00:00Z"),
  });
  await updateOrganizationBillingRow(previous.organizationId, {
    provider: "revenuecat",
    providerCustomerId: previous.user.userId,
    providerProductId: "sync_team_5_monthly:monthly",
    providerSubscriptionId: nativeSubscription.subscriptionId,
    seatCount: 5,
    status: "active",
  });
  await db
    .update(organizationBillingSeatAssignments)
    .set({
      assignmentSourceId: "existing-native-subscription",
      assignmentSourceType: "provider_event",
    })
    .where(
      eq(
        organizationBillingSeatAssignments.organizationId,
        previous.organizationId,
      ),
    );

  const eventId = crypto.randomUUID();
  const claimInput = {
    appUserId: destination.user.userId,
    auditEvent: { eventId, eventTimestamp: new Date() },
    organizationId: destination.organizationId,
    sourceId: eventId,
    subscription: nativeSubscription,
  };
  expect(await claimNativeSubscription(claimInput)).toEqual({
    duplicate: false,
    sourceOrganizationId: previous.organizationId,
  });

  expect(
    await readOrganizationBillingColumns(previous.organizationId),
  ).toMatchObject({
    providerSubscriptionId: null,
    seatCount: 0,
    status: "disabled",
  });
  expect(
    await readOrganizationBillingColumns(destination.organizationId),
  ).toMatchObject({
    providerCustomerId: destination.user.userId,
    providerProductId: "sync_team_5_monthly:monthly",
    providerSubscriptionId: nativeSubscription.subscriptionId,
    seatCount: 5,
    status: "active",
    trialExpiryAttemptCount: 0,
    trialExpiryLastError: null,
    trialExpiryNextAttemptAt: null,
  });
  const [audit] = await db
    .select({
      organizationId: revenuecatWebhookEvents.organizationId,
      sourceOrganizationId: revenuecatWebhookEvents.sourceOrganizationId,
      store: revenuecatWebhookEvents.store,
    })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  expect(audit).toEqual({
    organizationId: destination.organizationId,
    sourceOrganizationId: previous.organizationId,
    store: "PLAY_STORE",
  });
  const previousHistory = await runGetOrganizationBillingHistoryWorkflow(
    db,
    previous.organizationId,
    previous.user.userId,
  );
  const destinationHistory = await runGetOrganizationBillingHistoryWorkflow(
    db,
    destination.organizationId,
    destination.user.userId,
  );
  expect(
    previousHistory.some((entry) => entry.eventType === "TRANSFER_OUT"),
  ).toBe(true);
  expect(
    destinationHistory.some((entry) => entry.eventType === "TRANSFER_IN"),
  ).toBe(true);
  expect(
    await readOpenSeatAssignmentUserIds(previous.organizationId),
  ).toHaveLength(0);
  const releasedPreviousSeats = await db
    .select({ eventType: organizationBillingSeatEvents.eventType })
    .from(organizationBillingSeatEvents)
    .where(
      and(
        eq(
          organizationBillingSeatEvents.organizationId,
          previous.organizationId,
        ),
        eq(organizationBillingSeatEvents.eventType, "seat_released"),
        eq(organizationBillingSeatEvents.sourceId, eventId),
      ),
    );
  expect(releasedPreviousSeats.length).toBeGreaterThanOrEqual(1);

  expect(await claimNativeSubscription(claimInput)).toEqual({
    duplicate: true,
    sourceOrganizationId: null,
  });
});

test("moving a native subscription preserves a purged source generation", async () => {
  const previous = await registerPersonalOrg();
  const destination = await registerPersonalOrg();
  const nativeSubscription = buildNativeClaimSubscription(
    `GPA.${crypto.randomUUID()}`,
  );
  const purgedAt = new Date("2030-01-02T00:00:00Z");
  await updateOrganizationBillingRow(previous.organizationId, {
    provider: "revenuecat",
    providerCustomerId: previous.user.userId,
    providerProductId: nativeSubscription.productId,
    providerSubscriptionId: nativeSubscription.subscriptionId,
    purgedAt,
    seatCount: 5,
    status: "purged",
  });

  await claimNativeSubscription({
    appUserId: destination.user.userId,
    organizationId: destination.organizationId,
    subscription: nativeSubscription,
  });

  expect(
    await readOrganizationBillingColumns(previous.organizationId),
  ).toMatchObject({
    providerSubscriptionId: null,
    purgedAt,
    seatCount: 0,
    status: "purged",
  });
  await expect(
    claimNativeSubscription({
      appUserId: previous.user.userId,
      organizationId: previous.organizationId,
      subscription: nativeSubscription,
    }),
  ).rejects.toThrow(
    "Organization purge is terminal; provision a replacement organization",
  );
});

test("allows a custom destination and rejects Stripe-bound destinations", async () => {
  const destination = await registerPersonalOrg();
  const customOrganizationId = crypto.randomUUID();
  await db.insert(organizations).values({
    adminGroupId: crypto.randomUUID(),
    id: customOrganizationId,
    memberGroupId: crypto.randomUUID(),
    rootContainerId: crypto.randomUUID(),
  });
  await db.insert(organizationBilling).values({
    organizationId: customOrganizationId,
  });

  await expect(
    claimNativeSubscription({
      appUserId: destination.user.userId,
      organizationId: customOrganizationId,
      subscription: buildNativeClaimSubscription(crypto.randomUUID()),
    }),
  ).resolves.toMatchObject({ duplicate: false });

  await db
    .update(organizationBillingStripeSeats)
    .set({ subscriptionId: `sub_${crypto.randomUUID()}` })
    .where(
      eq(
        organizationBillingStripeSeats.organizationId,
        destination.organizationId,
      ),
    );
  await expect(
    claimNativeSubscription({
      appUserId: destination.user.userId,
      organizationId: destination.organizationId,
      subscription: buildNativeClaimSubscription(crypto.randomUUID()),
    }),
  ).rejects.toThrow(
    "Cancel the organization's web subscription before moving a native subscription",
  );
});

test("rejects unknown products and a different destination subscription", async () => {
  const destination = await registerPersonalOrg();
  await expect(
    claimNativeSubscription({
      appUserId: destination.user.userId,
      organizationId: destination.organizationId,
      subscription: {
        ...buildNativeClaimSubscription(crypto.randomUUID()),
        productId: "unconfigured_native_product",
      },
    }),
  ).rejects.toThrow(
    "The native subscription product is not configured for sync billing",
  );
  await seedNativeSubscriptionBinding({
    buyerId: destination.user.userId,
    eventTimestamp: new Date(),
    organizationId: destination.organizationId,
    productId: "sync_solo_monthly:monthly",
    store: "PLAY_STORE",
    subscriptionId: "existing-native-subscription",
    transactionId: "existing-native-subscription",
  });
  await expect(
    claimNativeSubscription({
      appUserId: destination.user.userId,
      organizationId: destination.organizationId,
      subscription: buildNativeClaimSubscription(crypto.randomUUID()),
    }),
  ).rejects.toThrow("The organization already has a different subscription");
});

test("revalidates terminal state after a successful purchase preflight", async () => {
  const destination = await registerPersonalOrg();
  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      destination.organizationId,
      destination.user.userId,
      "app_store",
    ),
  ).toEqual({ eligible: true, reason: null });
  for (const status of ["deleting", "purged"] as const) {
    await updateOrganizationBillingRow(destination.organizationId, { status });
    await expect(
      claimNativeSubscription({
        appUserId: destination.user.userId,
        organizationId: destination.organizationId,
        subscription: buildNativeClaimSubscription(crypto.randomUUID()),
      }),
    ).rejects.toThrow(
      "Organization purge is terminal; provision a replacement organization",
    );
  }
});

test("revalidates an active Stripe checkout after native preflight", async () => {
  const destination = await registerPersonalOrg();
  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      destination.organizationId,
      destination.user.userId,
      "app_store",
    ),
  ).toEqual({ eligible: true, reason: null });
  const now = new Date();
  await updateOrganizationBillingRow(destination.organizationId, {
    checkoutAttemptExpiresAt: new Date(now.getTime() + 60_000),
    checkoutAttemptId: crypto.randomUUID(),
  });

  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      destination.organizationId,
      destination.user.userId,
      "app_store",
    ),
  ).toEqual({ eligible: false, reason: "stripe_subscription_conflict" });
  await expect(
    claimNativeSubscription({
      appUserId: destination.user.userId,
      now,
      organizationId: destination.organizationId,
      subscription: buildNativeClaimSubscription(crypto.randomUUID()),
    }),
  ).rejects.toThrow("A web checkout is already in progress");
});

for (const conflict of [
  {
    name: "active billing without provider identity",
    values: { status: "active" as const },
  },
  {
    name: "a partial provider identity",
    values: { providerCustomerId: "stale-customer" },
  },
]) {
  test(`claim revalidation rejects ${conflict.name}`, async () => {
    const destination = await registerPersonalOrg();
    await updateOrganizationBillingRow(
      destination.organizationId,
      conflict.values,
    );
    await expect(
      claimNativeSubscription({
        appUserId: destination.user.userId,
        organizationId: destination.organizationId,
        subscription: buildNativeClaimSubscription(crypto.randomUUID()),
      }),
    ).rejects.toThrow("Native subscription claim is ineligible");
  });
}

test("concurrent claims leave one owner", async () => {
  const first = await registerPersonalOrg();
  const second = await registerPersonalOrg();
  const nativeSubscription = buildNativeClaimSubscription(
    `GPA.${crypto.randomUUID()}`,
  );
  const claims = await Promise.allSettled([
    claimNativeSubscription({
      appUserId: first.user.userId,
      organizationId: first.organizationId,
      subscription: nativeSubscription,
    }),
    claimNativeSubscription({
      appUserId: second.user.userId,
      organizationId: second.organizationId,
      subscription: nativeSubscription,
    }),
  ]);

  if (claims.every((claim) => claim.status === "rejected")) {
    await claimNativeSubscription({
      appUserId: first.user.userId,
      organizationId: first.organizationId,
      subscription: nativeSubscription,
    });
  }
  const owners = await db
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(
      eq(
        organizationBilling.providerSubscriptionId,
        nativeSubscription.subscriptionId,
      ),
    );
  expect(owners).toHaveLength(1);
});
