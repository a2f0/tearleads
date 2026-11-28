import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq, isNull } from "drizzle-orm";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { playReplacementApiDeps } from "../../../test/helpers/revenuecatPlayReplacement";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

async function registerPersonalOrg() {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  return { organizationId, user };
}

test("blank original_transaction_id normalizes to null instead of poisoning unique index", async () => {
  const first = await registerPersonalOrg();
  const second = await registerPersonalOrg();
  const now = Date.now();
  for (const target of [first, second]) {
    const outcome = await runRevenueCatWebhookWorkflow(db, {
      app_user_id: target.user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: "",
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "PROMOTIONAL",
      subscriber_attributes: { orgId: { value: target.organizationId } },
      type: "INITIAL_PURCHASE",
    });
    expect(outcome).toEqual({
      billingStatus: "active",
      organizationId: target.organizationId,
      status: "applied",
    });
    const [row] = await db
      .select({ subId: organizationBilling.providerSubscriptionId })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, target.organizationId));
    expect(row?.subId).toBeNull();
  }
});

test("PROMOTIONAL and RC_BILLING revokes cannot disable an unbound or victim organization", async () => {
  const victim = await registerPersonalOrg();
  const attacker = createTestUser();
  const now = Date.now();
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: victim.user.userId,
    entitlement_ids: ["sync"],
    event_timestamp_ms: now,
    expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
    id: crypto.randomUUID(),
    original_transaction_id: `sub_${crypto.randomUUID()}`,
    product_id: "sync_solo_monthly",
    purchased_at_ms: now,
    store: "APP_STORE",
    subscriber_attributes: { orgId: { value: victim.organizationId } },
    type: "INITIAL_PURCHASE",
  });

  for (const store of ["PROMOTIONAL", "RC_BILLING"] as const) {
    for (const type of ["EXPIRATION", "SUBSCRIPTION_PAUSED"] as const) {
      const outcome = await runRevenueCatWebhookWorkflow(db, {
        app_user_id: attacker.userId,
        event_timestamp_ms: now + 5_000,
        id: crypto.randomUUID(),
        product_id: "sync_solo_monthly",
        store,
        subscriber_attributes: { orgId: { value: victim.organizationId } },
        type,
      });
      expect(outcome.status).toBe("ignored");
    }
  }

  const selfPromoRevoke = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: victim.user.userId,
    event_timestamp_ms: now + 6_000,
    id: crypto.randomUUID(),
    product_id: "sync_solo_monthly",
    store: "PROMOTIONAL",
    subscriber_attributes: { orgId: { value: victim.organizationId } },
    type: "EXPIRATION",
  });
  expect(selfPromoRevoke).toEqual({
    reason: "Promotional revoke does not match a bound promotional entitlement",
    status: "ignored",
  });

  const [stillActive] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, victim.organizationId));
  expect(stillActive?.status).toBe("active");

  const promoOrg = await registerPersonalOrg();
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: promoOrg.user.userId,
    event_timestamp_ms: now,
    expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
    id: crypto.randomUUID(),
    product_id: "sync_solo_monthly",
    store: "PROMOTIONAL",
    subscriber_attributes: { orgId: { value: promoOrg.organizationId } },
    type: "INITIAL_PURCHASE",
  });
  const promoExpire = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: promoOrg.user.userId,
    event_timestamp_ms: now + 7_000,
    id: crypto.randomUUID(),
    product_id: "sync_solo_monthly",
    store: "PROMOTIONAL",
    subscriber_attributes: { orgId: { value: promoOrg.organizationId } },
    type: "EXPIRATION",
  });
  expect(promoExpire).toEqual({
    billingStatus: "disabled",
    organizationId: promoOrg.organizationId,
    status: "applied",
  });
});

test("disabled org with prior Play PRODUCT_CHANGE accepts a fresh Play INITIAL_PURCHASE", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = Date.now();
  const oldToken = `GPA.old-${crypto.randomUUID()}`;
  const newToken = `GPA.new-${crypto.randomUUID()}`;

  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now,
    expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
    id: crypto.randomUUID(),
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    purchased_at_ms: now,
    store: "PLAY_STORE",
    subscriber_attributes: { orgId: { value: organizationId } },
    type: "INITIAL_PURCHASE",
  });
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now + 1_000,
    id: crypto.randomUUID(),
    new_product_id: "sync_solo_monthly",
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    store: "PLAY_STORE",
    subscriber_attributes: { orgId: { value: organizationId } },
    type: "PRODUCT_CHANGE",
  });
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now + 2_000,
    id: crypto.randomUUID(),
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    store: "PLAY_STORE",
    type: "EXPIRATION",
  });

  const resubscribe = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 3_000,
      expiration_at_ms: now + 60 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: newToken,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now + 3_000,
      store: "PLAY_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now + 3_000),
    {
      revenuecat: playReplacementApiDeps({
        appUserId: user.userId,
        predecessorSubscriptionId: oldToken,
        productId: "sync_solo_monthly",
        replacementRevenueCatSubscriptionId: "sub_brand_new_distinct",
        replacementSubscriptionId: newToken,
      }),
    },
  );
  expect(resubscribe).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});

test("continuation grants preserve stored period bounds and paid revoke releases seats", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = Date.now();
  const periodStart = now - 10_000;
  const periodEnd = now + 30 * 24 * 60 * 60 * 1_000;
  const subId = `app_cont_${crypto.randomUUID()}`;

  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now,
      expiration_at_ms: periodEnd,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      product_id: "sync_solo_monthly",
      purchased_at_ms: periodStart,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now),
  );

  const uncanceled = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      type: "UNCANCELLATION",
    },
    new Date(now + 1_000),
  );
  expect(uncanceled).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });

  const [afterUncancel] = await db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      seatCount: organizationBilling.seatCount,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(afterUncancel?.currentPeriodStartsAt?.getTime()).toBe(periodStart);
  expect(afterUncancel?.currentPeriodEndsAt?.getTime()).toBe(periodEnd);
  expect(afterUncancel?.seatCount).toBe(1);

  const expireEventId = crypto.randomUUID();
  const expired = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 2_000,
      id: expireEventId,
      original_transaction_id: subId,
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      type: "EXPIRATION",
    },
    new Date(now + 2_000),
  );
  expect(expired).toEqual({
    billingStatus: "disabled",
    organizationId,
    status: "applied",
  });
  const [afterExpire] = await db
    .select({
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(afterExpire).toEqual({ seatCount: 0, seatPeriodKey: null });

  const openSeats = await db
    .select({ id: organizationBillingSeatAssignments.id })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  expect(openSeats).toHaveLength(0);

  const resetEvents = await db
    .select({
      eventType: organizationBillingSeatEvents.eventType,
      quantityDelta: organizationBillingSeatEvents.quantityDelta,
    })
    .from(organizationBillingSeatEvents)
    .where(
      and(
        eq(organizationBillingSeatEvents.organizationId, organizationId),
        eq(organizationBillingSeatEvents.sourceId, expireEventId),
      ),
    );
  expect(resetEvents).toEqual(
    expect.arrayContaining([
      { eventType: "licensed_seat_count_reset", quantityDelta: -1 },
      { eventType: "seat_released", quantityDelta: 0 },
    ]),
  );

  // A paused/lapsed native org with seatCount = 0 recovers on a product-less continuation.
  const resumed = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 3_000,
      expiration_at_ms: periodEnd + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      purchased_at_ms: now + 3_000,
      store: "APP_STORE",
      type: "RENEWAL",
    },
    new Date(now + 3_000),
  );
  expect(resumed).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});

test("whitespace original_transaction_id cannot bypass tokenless native purchase guard", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = Date.now();
  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: "   ",
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now),
  );
  expect(outcome).toEqual({
    reason: "Native purchase is missing a subscription identifier",
    status: "retry",
  });
});

test("rotated-price Stripe org recovers after revoke preserving period bounds, and revoke preserves checkoutAttempt", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = new Date();
  const periodStart = new Date(now.getTime() - 60_000);
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
  const subId = `sub_rot_${crypto.randomUUID()}`;
  const itemId = `si_rot_${crypto.randomUUID()}`;
  const inFlightAttemptId = crypto.randomUUID();
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    appliedPaidCapacity: 5,
    billingPeriodEndsAt: periodEnd,
    billingPeriodStartsAt: periodStart,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    organizationId,
    priceId: "price_rotated_old",
    subscriptionId: subId,
    subscriptionItemId: itemId,
  });
  await db
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
      checkoutAttemptId: inFlightAttemptId,
      currentPeriodEndsAt: periodEnd,
      currentPeriodStartsAt: periodStart,
      provider: "revenuecat",
      providerCustomerId: user.userId,
      providerProductId: "price_rotated_old",
      providerSubscriptionId: subId,
      seatCount: 5,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  // Revoke resets seatCount to 0 without wiping an in-flight re-subscription attempt.
  const revoked = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now.getTime(),
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      store: "STRIPE",
      transaction_id: itemId,
      type: "EXPIRATION",
    },
    now,
    { stripe: { env: { STRIPE_SYNC_TEAM_5_PRICE_ID: "price_rotated_new" } } },
  );
  expect(revoked).toEqual({
    billingStatus: "disabled",
    organizationId,
    status: "applied",
  });
  const [afterRevoke] = await db
    .select({
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
      seatCount: organizationBilling.seatCount,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(afterRevoke).toEqual({
    checkoutAttemptId: inFlightAttemptId,
    seatCount: 0,
  });

  // Rotated-price Stripe continuation omitting period bounds recovers capacity & keeps dates.
  const recovered = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now.getTime() + 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      store: "STRIPE",
      transaction_id: itemId,
      type: "UNCANCELLATION",
    },
    new Date(now.getTime() + 1_000),
    { stripe: { env: { STRIPE_SYNC_TEAM_5_PRICE_ID: "price_rotated_new" } } },
  );
  expect(recovered).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  const [afterRecover] = await db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(afterRecover?.seatCount).toBe(5);
  expect(afterRecover?.seatPeriodKey).not.toBeNull();
  expect(afterRecover?.currentPeriodStartsAt?.getTime()).toBe(
    periodStart.getTime(),
  );
  expect(afterRecover?.currentPeriodEndsAt?.getTime()).toBe(
    periodEnd.getTime(),
  );
  const recoveredSeats = await db
    .select({ userId: organizationBillingSeatAssignments.userId })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  expect(recoveredSeats).toEqual([{ userId: user.userId }]);
});
