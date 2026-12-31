import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  registerLocalPersonalOrg,
  seedPurgedPersonalOrgReplacement,
  seedStripeBillingAndSeats,
} from "../../../../test/helpers/billing/billingWorkflowFixtures";
import {
  revenuecatPurchaseEvent,
  THIRTY_DAYS_MS,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import { workersFetch } from "../../../../test/helpers/workersFetch";
import { fetchRevenueCatManagementUrl } from "../../../billing/revenueCatApi";
import {
  PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  SANDBOX_IGNORED_REASON,
} from "../../../billing/revenuecatWebhook";
import { runNativePurchaseEligibilityWorkflow } from "../nativePurchaseEligibility";
import {
  runAuthorizeNativeSubscriptionClaimWorkflow,
  runClaimNativeSubscriptionWorkflow,
} from "../nativeSubscriptionClaim";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";
import { resolveLifecycleOwnershipConflict } from "./revenuecatWebhookOwnership";

function nativeGrantConflictTransition(userId: string, subscriptionId: string) {
  return {
    fields: {
      currentPeriodEndsAt: null,
      currentPeriodStartsAt: null,
      disabledAt: null,
      entitlementId: "sync",
      provider: "revenuecat" as const,
      providerCustomerId: userId,
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: subscriptionId,
      providerTransactionId: null,
      purgeAfter: null,
      seatCount: 1,
      status: "active" as const,
      trialEndsAt: null,
      trialExpiryAttemptCount: 0 as const,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
    },
    kind: "grant" as const,
  };
}

test("purged personal org replacement allows native eligibility, purchase, and restore claim", async () => {
  const { replacement } = await seedPurgedPersonalOrgReplacement();

  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      replacement.organizationId,
      replacement.user.userId,
      "app_store",
    ),
  ).toEqual({ eligible: true, reason: null });

  await expect(
    runAuthorizeNativeSubscriptionClaimWorkflow(
      db,
      replacement.organizationId,
      replacement.user.userId,
    ),
  ).resolves.toBeUndefined();

  const claimed = await runClaimNativeSubscriptionWorkflow({
    appUserId: replacement.user.userId,
    db,
    organizationId: replacement.organizationId,
    requireRestoreIntent: true,
    requireSessionAccess: true,
    sourceId: `native-claim:${crypto.randomUUID()}`,
    subscription: {
      currentPeriodEndsAt: new Date(Date.now() + THIRTY_DAYS_MS),
      currentPeriodStartsAt: new Date(),
      productId: "sync_solo_monthly",
      store: "app_store",
      subscriptionId: `apple_${crypto.randomUUID()}`,
    },
  });
  expect(claimed.duplicate).toBe(false);

  const { replacement: replacement2 } =
    await seedPurgedPersonalOrgReplacement();
  const webhookOutcome = await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      {
        appUserId: replacement2.user.userId,
        at: Date.now(),
        organizationId: replacement2.organizationId,
      },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: `apple_${crypto.randomUUID()}`,
        product_id: "sync_solo_monthly",
        store: "APP_STORE",
      },
    ),
  );
  expect(webhookOutcome).toEqual({
    billingStatus: "active",
    organizationId: replacement2.organizationId,
    status: "applied",
  });
});

test("production rejects TEST_STORE webhooks without SANDBOX marker and test_store eligibility", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = Date.now();
  for (const environment of [undefined, null, "PRODUCTION"] as const) {
    const outcome = await runRevenueCatWebhookWorkflow(
      db,
      revenuecatPurchaseEvent(
        { appUserId: user.userId, at: now, organizationId },
        {
          entitlement_ids: ["sync"],
          original_transaction_id: `test_${crypto.randomUUID()}`,
          product_id: "sync_solo_monthly",
          store: "TEST_STORE",
          ...(environment === undefined ? {} : { environment }),
        },
      ),
      new Date(now),
      { env: {} },
    );
    expect(outcome).toEqual({
      reason: SANDBOX_IGNORED_REASON,
      status: "ignored",
    });
  }

  await expect(
    runNativePurchaseEligibilityWorkflow(
      db,
      organizationId,
      user.userId,
      "test_store",
      { env: {} },
    ),
  ).rejects.toThrow("Test Store purchases are not enabled");

  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      organizationId,
      user.userId,
      "test_store",
      { env: { REVENUECAT_ALLOW_SANDBOX_EVENTS: "true" } },
    ),
  ).toEqual({ eligible: true, reason: null });
});

test("RevenueCat API rejects unsafe management_url schemes and malicious next_page paths", async () => {
  const env = {
    REVENUECAT_PROJECT_ID: "proj_1",
    REVENUECAT_V2_SECRET_KEY: "sk_test",
  };
  for (const badUrl of [
    "javascript:alert(1)",
    "http://apps.apple.com/account/subscriptions",
    "https://user:pass@apps.apple.com/account/subscriptions",
    "intent://billing#Intent;end",
  ]) {
    const result = await fetchRevenueCatManagementUrl(
      "user-1",
      { subscriptionId: null, transactionId: null },
      {
        env,
        fetchImpl: workersFetch(async () =>
          Response.json({
            items: [{ gives_access: true, management_url: badUrl }],
          }),
        ),
      },
    );
    expect(result).toBeNull();
  }

  let calls = 0;
  const badNextPageResult = await fetchRevenueCatManagementUrl(
    "user-1",
    { subscriptionId: null, transactionId: null },
    {
      env,
      fetchImpl: workersFetch(async () => {
        calls += 1;
        return Response.json({
          items: [
            {
              gives_access: true,
              management_url: "https://apps.apple.com/account/subscriptions",
            },
          ],
          next_page: "@attacker.example/steal-bearer",
        });
      }),
    },
  );
  expect(calls).toBe(1);
  expect(badNextPageResult).toBeNull();
  invariant(calls === 1, "expected malicious next_page not to trigger a fetch");
});

test("applied Stripe grant clears checkoutAttempt columns and same-buyer move retries", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = new Date();
  const subId = `sub_clear_${crypto.randomUUID()}`;
  const itemId = `si_clear_${crypto.randomUUID()}`;
  await seedStripeBillingAndSeats({
    billing: {
      checkoutAttemptExpiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
      checkoutAttemptId: crypto.randomUUID(),
      checkoutAttemptMode: "inline",
      checkoutAttemptSeatQuantity: 1,
      checkoutAttemptStartedAt: now,
      checkoutAttemptUserId: user.userId,
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 1,
      billingPeriodEndsAt: new Date(now.getTime() + THIRTY_DAYS_MS),
      billingPeriodStartsAt: now,
      desiredPaidCapacity: 1,
      desiredRenewalQuantity: 1,
      priceId: "price_solo_clear",
      subscriptionId: subId,
      subscriptionItemId: itemId,
    },
  });
  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now.getTime(),
      expiration_at_ms: now.getTime() + THIRTY_DAYS_MS,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      product_id: "prod_solo",
      purchased_at_ms: now.getTime(),
      store: "STRIPE",
      transaction_id: itemId,
      type: "INITIAL_PURCHASE",
    },
    now,
    { stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_clear" } } },
  );
  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  const [after] = await db
    .select({
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(after).toEqual({
    checkoutAttemptExpiresAt: null,
    checkoutAttemptId: null,
  });

  const movedTarget = await registerLocalPersonalOrg();
  const movedSubId = `native_move_${crypto.randomUUID()}`;
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerCustomerId: user.userId,
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: movedSubId,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, movedTarget.organizationId));
  const uniqueConflict = Object.assign(new Error("duplicate key value"), {
    code: "23505",
    constraint: "organization_billing_provider_subscription_idx",
  });
  const transition = nativeGrantConflictTransition(user.userId, movedSubId);

  const moveOutcome = await resolveLifecycleOwnershipConflict({
    db,
    error: uniqueConflict,
    event: {
      app_user_id: user.userId,
      event_timestamp_ms: now.getTime(),
      id: crypto.randomUUID(),
      original_transaction_id: movedSubId,
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      type: "RENEWAL",
    },
    organizationId,
    transition,
  });
  expect(moveOutcome).toEqual({
    reason: "Native subscription ownership changed concurrently",
    status: "retry",
  });

  // When a different customer now owns the subscription, the stale event is ignored.
  const otherCustomerOutcome = await resolveLifecycleOwnershipConflict({
    db,
    error: uniqueConflict,
    event: {
      app_user_id: createTestUser().userId,
      event_timestamp_ms: now.getTime(),
      id: crypto.randomUUID(),
      original_transaction_id: movedSubId,
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      type: "RENEWAL",
    },
    organizationId,
    transition,
  });
  expect(otherCustomerOutcome).toEqual({
    reason: "Native subscription belongs to a different organization",
    status: "ignored",
  });
});

test("continuation ignores expired stored period on rotated/item-only Stripe and whitespace new_product_id on PRODUCT_CHANGE", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = new Date();
  const pastStart = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1_000);
  const pastEnd = new Date(now.getTime() - 60_000);
  const subId = `sub_exp_${crypto.randomUUID()}`;
  const itemId = `si_exp_${crypto.randomUUID()}`;
  await seedStripeBillingAndSeats({
    billing: {
      currentPeriodEndsAt: pastEnd,
      currentPeriodStartsAt: pastStart,
      provider: "revenuecat",
      providerCustomerId: user.userId,
      providerProductId: "price_rot_exp",
      providerSubscriptionId: subId,
      seatCount: 5,
      status: "active",
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 5,
      billingPeriodEndsAt: pastEnd,
      billingPeriodStartsAt: pastStart,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
      priceId: "price_rot_exp",
      subscriptionId: subId,
      subscriptionItemId: itemId,
    },
  });

  // Rotated-price Stripe continuation omitting expiration_at_ms with expired stored period ignores instead of retrying.
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: user.userId,
        event_timestamp_ms: now.getTime(),
        id: crypto.randomUUID(),
        store: "STRIPE",
        transaction_id: itemId,
        type: "UNCANCELLATION",
      },
      now,
      { stripe: { env: { STRIPE_SYNC_TEAM_5_PRICE_ID: "price_new" } } },
    ),
  ).toEqual({
    reason: "Grant event period has already expired",
    status: "ignored",
  });

  // Active configured Stripe continuation carrying only transaction_id preserves period & rejects expired period.
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: user.userId,
        event_timestamp_ms: now.getTime() + 1_000,
        id: crypto.randomUUID(),
        store: "STRIPE",
        transaction_id: itemId,
        type: "UNCANCELLATION",
      },
      new Date(now.getTime() + 1_000),
      { stripe: { env: { STRIPE_SYNC_TEAM_5_PRICE_ID: "price_rot_exp" } } },
    ),
  ).toEqual({
    reason: "Grant event period has already expired",
    status: "ignored",
  });

  // Whitespace-only new_product_id on Play PRODUCT_CHANGE classifies as missing destination.
  const playOrg = await registerLocalPersonalOrg();
  const playSub = `GPA.ws-${crypto.randomUUID()}`;
  await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      {
        appUserId: playOrg.user.userId,
        at: now.getTime(),
        organizationId: playOrg.organizationId,
      },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: playSub,
        product_id: "sync_solo_monthly",
        store: "PLAY_STORE",
      },
    ),
    now,
  );
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: playOrg.user.userId,
        event_timestamp_ms: now.getTime() + 1_000,
        id: crypto.randomUUID(),
        new_product_id: "   ",
        original_transaction_id: playSub,
        product_id: "sync_solo_monthly",
        store: "PLAY_STORE",
        type: "PRODUCT_CHANGE",
      },
      new Date(now.getTime() + 1_000),
    ),
  ).toEqual({
    reason: PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
    status: "ignored",
  });
});
