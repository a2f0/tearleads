import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { workersFetch } from "../../../test/helpers/workersFetch";
import { fetchRevenueCatManagementUrl } from "../../billing/revenueCatApi";
import {
  PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  SANDBOX_IGNORED_REASON,
} from "../../billing/revenuecatWebhook";
import { runNativePurchaseEligibilityWorkflow } from "./nativePurchaseEligibility";
import {
  runAuthorizeNativeSubscriptionClaimWorkflow,
  runClaimNativeSubscriptionWorkflow,
} from "./nativeSubscriptionClaim";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";
import { resolveLifecycleOwnershipConflict } from "./revenuecatWebhookOwnership";

async function registerPersonalOrg() {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  return { organizationId, user };
}

test("purged personal org replacement allows native eligibility, purchase, and restore claim", async () => {
  const purged = await registerPersonalOrg();
  const replacement = await registerPersonalOrg();
  await db
    .update(users)
    .set({ defaultOrganizationId: purged.organizationId })
    .where(eq(users.id, replacement.user.userId));
  await db
    .update(organizationBilling)
    .set({
      replacementOrganizationId: replacement.organizationId,
      status: "purged",
    })
    .where(eq(organizationBilling.organizationId, purged.organizationId));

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
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      currentPeriodStartsAt: new Date(),
      productId: "sync_solo_monthly",
      store: "app_store",
      subscriptionId: `apple_${crypto.randomUUID()}`,
    },
  });
  expect(claimed.duplicate).toBe(false);

  const purged2 = await registerPersonalOrg();
  const replacement2 = await registerPersonalOrg();
  await db
    .update(users)
    .set({ defaultOrganizationId: purged2.organizationId })
    .where(eq(users.id, replacement2.user.userId));
  await db
    .update(organizationBilling)
    .set({
      replacementOrganizationId: replacement2.organizationId,
      status: "purged",
    })
    .where(eq(organizationBilling.organizationId, purged2.organizationId));
  const now = Date.now();
  const webhookOutcome = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: replacement2.user.userId,
    entitlement_ids: ["sync"],
    event_timestamp_ms: now,
    expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
    id: crypto.randomUUID(),
    original_transaction_id: `apple_${crypto.randomUUID()}`,
    product_id: "sync_solo_monthly",
    purchased_at_ms: now,
    store: "APP_STORE",
    subscriber_attributes: { orgId: { value: replacement2.organizationId } },
    type: "INITIAL_PURCHASE",
  });
  expect(webhookOutcome).toEqual({
    billingStatus: "active",
    organizationId: replacement2.organizationId,
    status: "applied",
  });
});

test("production rejects TEST_STORE webhooks without SANDBOX marker and test_store eligibility", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = Date.now();
  for (const environment of [undefined, null, "PRODUCTION"] as const) {
    const outcome = await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: user.userId,
        entitlement_ids: ["sync"],
        event_timestamp_ms: now,
        expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
        id: crypto.randomUUID(),
        original_transaction_id: `test_${crypto.randomUUID()}`,
        product_id: "sync_solo_monthly",
        purchased_at_ms: now,
        store: "TEST_STORE",
        subscriber_attributes: { orgId: { value: organizationId } },
        type: "INITIAL_PURCHASE",
        ...(environment === undefined ? {} : { environment }),
      },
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
  const { organizationId, user } = await registerPersonalOrg();
  const now = new Date();
  const subId = `sub_clear_${crypto.randomUUID()}`;
  const itemId = `si_clear_${crypto.randomUUID()}`;
  await db
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
      checkoutAttemptId: crypto.randomUUID(),
      checkoutAttemptMode: "inline",
      checkoutAttemptSeatQuantity: 1,
      checkoutAttemptStartedAt: now,
      checkoutAttemptUserId: user.userId,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    appliedPaidCapacity: 1,
    billingPeriodEndsAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000),
    billingPeriodStartsAt: now,
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    organizationId,
    priceId: "price_solo_clear",
    subscriptionId: subId,
    subscriptionItemId: itemId,
  });
  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now.getTime(),
      expiration_at_ms: now.getTime() + 30 * 24 * 60 * 60 * 1_000,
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

  const movedTarget = await registerPersonalOrg();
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
    transition: {
      fields: {
        currentPeriodEndsAt: null,
        currentPeriodStartsAt: null,
        disabledAt: null,
        entitlementId: "sync",
        provider: "revenuecat",
        providerCustomerId: user.userId,
        providerProductId: "sync_solo_monthly",
        providerSubscriptionId: movedSubId,
        providerTransactionId: null,
        purgeAfter: null,
        seatCount: 1,
        status: "active",
        trialEndsAt: null,
        trialExpiryAttemptCount: 0,
        trialExpiryLastError: null,
        trialExpiryNextAttemptAt: null,
      },
      kind: "grant",
    },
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
    transition: {
      fields: {
        currentPeriodEndsAt: null,
        currentPeriodStartsAt: null,
        disabledAt: null,
        entitlementId: "sync",
        provider: "revenuecat",
        providerCustomerId: user.userId,
        providerProductId: "sync_solo_monthly",
        providerSubscriptionId: movedSubId,
        providerTransactionId: null,
        purgeAfter: null,
        seatCount: 1,
        status: "active",
        trialEndsAt: null,
        trialExpiryAttemptCount: 0,
        trialExpiryLastError: null,
        trialExpiryNextAttemptAt: null,
      },
      kind: "grant",
    },
  });
  expect(otherCustomerOutcome).toEqual({
    reason: "Native subscription belongs to a different organization",
    status: "ignored",
  });
});

test("continuation ignores expired stored period on rotated/item-only Stripe and whitespace new_product_id on PRODUCT_CHANGE", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = new Date();
  const pastStart = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1_000);
  const pastEnd = new Date(now.getTime() - 60_000);
  const subId = `sub_exp_${crypto.randomUUID()}`;
  const itemId = `si_exp_${crypto.randomUUID()}`;
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    appliedPaidCapacity: 5,
    billingPeriodEndsAt: pastEnd,
    billingPeriodStartsAt: pastStart,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    organizationId,
    priceId: "price_rot_exp",
    subscriptionId: subId,
    subscriptionItemId: itemId,
  });
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: pastEnd,
      currentPeriodStartsAt: pastStart,
      provider: "revenuecat",
      providerCustomerId: user.userId,
      providerProductId: "price_rot_exp",
      providerSubscriptionId: subId,
      seatCount: 5,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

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
  const playOrg = await registerPersonalOrg();
  const playSub = `GPA.ws-${crypto.randomUUID()}`;
  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: playOrg.user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now.getTime(),
      expiration_at_ms: now.getTime() + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: playSub,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now.getTime(),
      store: "PLAY_STORE",
      subscriber_attributes: { orgId: { value: playOrg.organizationId } },
      type: "INITIAL_PURCHASE",
    },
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
