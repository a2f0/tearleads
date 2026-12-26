import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import {
  readBillingStatusValue,
  readOpenSeatAssignmentUserIds,
  registerLocalPersonalOrg,
  seedStripeBillingAndSeats,
} from "../../../test/helpers/billingWorkflowFixtures";
import { playReplacementApiDeps } from "../../../test/helpers/revenuecatPlayReplacement";
import {
  laterRevenueCatEvent,
  revenuecatPurchaseEvent,
  THIRTY_DAYS_MS,
} from "../../../test/helpers/revenuecatWebhook";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

test("blank original_transaction_id normalizes to null instead of poisoning unique index", async () => {
  const first = await registerLocalPersonalOrg();
  const second = await registerLocalPersonalOrg();
  const now = Date.now();
  for (const target of [first, second]) {
    const outcome = await runRevenueCatWebhookWorkflow(
      db,
      revenuecatPurchaseEvent(
        {
          appUserId: target.user.userId,
          at: now,
          organizationId: target.organizationId,
        },
        {
          entitlement_ids: ["sync"],
          original_transaction_id: "",
          product_id: "sync_solo_monthly",
          store: "PROMOTIONAL",
        },
      ),
    );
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
  const victim = await registerLocalPersonalOrg();
  const attacker = createTestUser();
  const now = Date.now();
  await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      {
        appUserId: victim.user.userId,
        at: now,
        organizationId: victim.organizationId,
      },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: `sub_${crypto.randomUUID()}`,
        product_id: "sync_solo_monthly",
        store: "APP_STORE",
      },
    ),
  );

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
  expect(await readBillingStatusValue(victim.organizationId)).toBe("active");

  const promoOrg = await registerLocalPersonalOrg();
  const promoInitial = revenuecatPurchaseEvent(
    {
      appUserId: promoOrg.user.userId,
      at: now,
      organizationId: promoOrg.organizationId,
    },
    {
      product_id: "sync_solo_monthly",
      purchased_at_ms: undefined,
      store: "PROMOTIONAL",
    },
  );
  await runRevenueCatWebhookWorkflow(db, promoInitial);
  const promoExpire = await runRevenueCatWebhookWorkflow(
    db,
    laterRevenueCatEvent(promoInitial, now + 7_000, {
      expiration_at_ms: undefined,
      purchased_at_ms: undefined,
      type: "EXPIRATION",
    }),
  );
  expect(promoExpire).toEqual({
    billingStatus: "disabled",
    organizationId: promoOrg.organizationId,
    status: "applied",
  });
});

test("disabled org with prior Play PRODUCT_CHANGE accepts a fresh Play INITIAL_PURCHASE", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = Date.now();
  const oldToken = `GPA.old-${crypto.randomUUID()}`;
  const newToken = `GPA.new-${crypto.randomUUID()}`;

  const initial = revenuecatPurchaseEvent(
    { appUserId: user.userId, at: now, organizationId },
    {
      original_transaction_id: oldToken,
      product_id: "sync_team_5_monthly",
      store: "PLAY_STORE",
    },
  );
  await runRevenueCatWebhookWorkflow(db, initial);
  await runRevenueCatWebhookWorkflow(
    db,
    laterRevenueCatEvent(initial, now + 1_000, {
      expiration_at_ms: undefined,
      new_product_id: "sync_solo_monthly",
      purchased_at_ms: undefined,
      type: "PRODUCT_CHANGE",
    }),
  );
  await runRevenueCatWebhookWorkflow(
    db,
    laterRevenueCatEvent(initial, now + 2_000, {
      expiration_at_ms: undefined,
      purchased_at_ms: undefined,
      subscriber_attributes: undefined,
      type: "EXPIRATION",
    }),
  );

  const resubscribe = await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      { appUserId: user.userId, at: now + 3_000, organizationId },
      {
        expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
        original_transaction_id: newToken,
        product_id: "sync_solo_monthly",
        store: "PLAY_STORE",
      },
    ),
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
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = Date.now();
  const periodStart = now - 10_000;
  const periodEnd = now + THIRTY_DAYS_MS;
  const subId = `app_cont_${crypto.randomUUID()}`;

  await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      { appUserId: user.userId, at: now, organizationId },
      {
        expiration_at_ms: periodEnd,
        original_transaction_id: subId,
        product_id: "sync_solo_monthly",
        purchased_at_ms: periodStart,
        store: "APP_STORE",
      },
    ),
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
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toHaveLength(0);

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
      expiration_at_ms: periodEnd + THIRTY_DAYS_MS,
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
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = Date.now();
  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      { appUserId: user.userId, at: now, organizationId },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: "   ",
        product_id: "sync_solo_monthly",
        store: "APP_STORE",
      },
    ),
    new Date(now),
  );
  expect(outcome).toEqual({
    reason: "Native purchase is missing a subscription identifier",
    status: "retry",
  });
});

test("rotated-price Stripe org recovers after revoke preserving period bounds, and revoke preserves checkoutAttempt", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = new Date();
  const periodStart = new Date(now.getTime() - 60_000);
  const periodEnd = new Date(now.getTime() + THIRTY_DAYS_MS);
  const subId = `sub_rot_${crypto.randomUUID()}`;
  const itemId = `si_rot_${crypto.randomUUID()}`;
  const inFlightAttemptId = crypto.randomUUID();
  await seedStripeBillingAndSeats({
    billing: {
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
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 5,
      billingPeriodEndsAt: periodEnd,
      billingPeriodStartsAt: periodStart,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
      priceId: "price_rotated_old",
      subscriptionId: subId,
      subscriptionItemId: itemId,
    },
  });

  const rotatedStripeDeps = {
    stripe: { env: { STRIPE_SYNC_TEAM_5_PRICE_ID: "price_rotated_new" } },
  };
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
    rotatedStripeDeps,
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
    rotatedStripeDeps,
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
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([
    user.userId,
  ]);
});
