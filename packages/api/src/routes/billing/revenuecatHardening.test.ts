import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { workersFetch } from "../../../test/helpers/workersFetch";
import { classifyRevenueCatEvent } from "../../billing/revenuecatWebhook";
import { processRevenueCatWebhook } from "../../services/billing/revenuecatWebhook";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { runRevenueCatWebhookWorkflow } from "../../workflows/billing/revenuecatWebhook";
import { createRevenueCatWebhookRoute } from "./revenuecatWebhook";

const TEST_AUTH = "Bearer test-rc-hardening-secret";
const WEBHOOK_AUTH_ENV = "REVENUECAT_WEBHOOK_AUTH_HEADER";

async function registerPersonalOrg() {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  return { organizationId, user };
}

test("webhook route accepts nullable entitlement_ids/subscriber_attributes and rejects blank ids", async () => {
  const previousAuth = process.env[WEBHOOK_AUTH_ENV];
  process.env[WEBHOOK_AUTH_ENV] = TEST_AUTH;
  try {
    const app = createRevenueCatWebhookRoute(getDefaultApiServiceRuntime());
    const { organizationId, user } = await registerPersonalOrg();
    const now = Date.now();
    const subId = `app_sub_${crypto.randomUUID()}`;
    await runRevenueCatWebhookWorkflow(db, {
      app_user_id: user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    });

    const expirationResponse = await app.request(
      "/billing/revenuecat/webhook",
      {
        method: "POST",
        headers: {
          Authorization: TEST_AUTH,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          api_version: "1.0",
          event: {
            app_user_id: user.userId,
            entitlement_ids: null,
            event_timestamp_ms: now + 1000,
            id: crypto.randomUUID(),
            original_transaction_id: subId,
            product_id: "sync_solo_monthly",
            store: "APP_STORE",
            subscriber_attributes: null,
            type: "EXPIRATION",
          },
        }),
      },
    );
    expect(expirationResponse.status).toBe(200);
    expect(await expirationResponse.json()).toEqual({
      outcome: "applied",
      received: true,
    });

    const blankIdResponse = await app.request("/billing/revenuecat/webhook", {
      method: "POST",
      headers: {
        Authorization: TEST_AUTH,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        api_version: "1.0",
        event: {
          app_user_id: user.userId,
          event_timestamp_ms: now + 2000,
          id: "   ",
          type: "TEST",
        },
      }),
    });
    expect(blankIdResponse.status).toBe(400);

    const blankUserResponse = await app.request("/billing/revenuecat/webhook", {
      method: "POST",
      headers: {
        Authorization: TEST_AUTH,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        api_version: "1.0",
        event: {
          app_user_id: "   ",
          event_timestamp_ms: now + 2100,
          id: crypto.randomUUID(),
          type: "EXPIRATION",
        },
      }),
    });
    expect(blankUserResponse.status).toBe(400);
    expect(
      classifyRevenueCatEvent(
        {
          app_user_id: "   ",
          event_timestamp_ms: now + 2100,
          id: crypto.randomUUID(),
          product_id: "sync_solo_monthly",
          store: "APP_STORE",
          type: "INITIAL_PURCHASE",
        },
        new Date(now + 2100),
      ),
    ).toEqual({ kind: "ignore", reason: "Event carried no app user id" });

    // TRANSFER events use loosePlainObject; extra app_user_id: null or "" must not 500/400.
    for (const extraAppUserId of [null, ""]) {
      const transferId = `transfer_extra_${crypto.randomUUID()}`;
      await db.insert(revenuecatWebhookEvents).values({
        appUserId: user.userId,
        eventId: transferId,
        eventTimestamp: new Date(now + 3000),
        eventType: "TRANSFER",
        organizationId,
        outcome: "applied",
        store: "PLAY_STORE",
      });
      const transferResponse = await app.request(
        "/billing/revenuecat/webhook",
        {
          method: "POST",
          headers: {
            Authorization: TEST_AUTH,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            api_version: "1.0",
            event: {
              app_user_id: extraAppUserId,
              event_timestamp_ms: now + 3000,
              id: transferId,
              store: "PLAY_STORE",
              transferred_from: [crypto.randomUUID()],
              transferred_to: [user.userId],
              type: "TRANSFER",
            },
          }),
        },
      );
      expect(transferResponse.status).toBe(200);
      expect(await transferResponse.json()).toEqual({
        outcome: "duplicate",
        received: true,
      });
    }
  } finally {
    if (previousAuth === undefined) {
      delete process.env[WEBHOOK_AUTH_ENV];
    } else {
      process.env[WEBHOOK_AUTH_ENV] = previousAuth;
    }
  }
});

test("already-claimed TRANSFER redelivery short-circuits before calling RevenueCat", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const eventId = `transfer_dup_${crypto.randomUUID()}`;
  await db.insert(revenuecatWebhookEvents).values({
    appUserId: user.userId,
    eventId,
    eventTimestamp: new Date(),
    eventType: "TRANSFER",
    organizationId,
    outcome: "applied",
    store: "PLAY_STORE",
  });
  const outcome = await processRevenueCatWebhook(
    getDefaultApiServiceRuntime(),
    {
      environment: "PRODUCTION",
      event_timestamp_ms: Date.now(),
      id: eventId,
      store: "PLAY_STORE",
      transferred_from: [crypto.randomUUID()],
      transferred_to: [user.userId],
      type: "TRANSFER",
    },
    {
      env: {
        REVENUECAT_PROJECT_ID: "proj_1",
        REVENUECAT_V2_SECRET_KEY: "sk_test",
      },
      fetchImpl: workersFetch(async () => {
        throw new Error("Duplicate transfer must not reach RevenueCat");
      }),
    },
  );
  expect(outcome).toEqual({ status: "duplicate" });
});

test("distinct promotional subscription ids cannot revoke another org, and new purchase does not inherit expired tokenless period", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const now = Date.now();
  const promoSubA = `promo_sub_a_${crypto.randomUUID()}`;
  const promoSubB = `promo_sub_b_${crypto.randomUUID()}`;
  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: promoSubA,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "PROMOTIONAL",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now),
  );
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: user.userId,
        event_timestamp_ms: now + 1_000,
        id: crypto.randomUUID(),
        original_transaction_id: promoSubB,
        product_id: "sync_solo_monthly",
        store: "PROMOTIONAL",
        subscriber_attributes: { orgId: { value: organizationId } },
        type: "EXPIRATION",
      },
      new Date(now + 1_000),
    ),
  ).toEqual({
    reason: "Promotional revoke does not match a bound promotional entitlement",
    status: "ignored",
  });
  // A tokenless promotional revoke cannot revoke a tokenized promotional binding either.
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: user.userId,
        event_timestamp_ms: now + 1_100,
        id: crypto.randomUUID(),
        product_id: "sync_solo_monthly",
        store: "PROMOTIONAL",
        subscriber_attributes: { orgId: { value: organizationId } },
        type: "EXPIRATION",
      },
      new Date(now + 1_100),
    ),
  ).toEqual({
    reason: "Promotional revoke does not match a bound promotional entitlement",
    status: "ignored",
  });

  // Tokenless expired promotional grant followed by a tokenless NON_RENEWING_PURCHASE omitting dates does not inherit expired end.
  const second = await registerPersonalOrg();
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date(now - 60_000),
      currentPeriodStartsAt: new Date(now - 31 * 24 * 60 * 60 * 1_000),
      provider: "revenuecat",
      providerCustomerId: second.user.userId,
      providerProductId: "promotional:sync_solo_monthly",
      providerSubscriptionId: null,
      seatCount: 0,
      status: "disabled",
    })
    .where(eq(organizationBilling.organizationId, second.organizationId));
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: second.user.userId,
        entitlement_ids: ["sync"],
        event_timestamp_ms: now + 2_000,
        id: crypto.randomUUID(),
        product_id: "sync_solo_monthly",
        store: "PROMOTIONAL",
        subscriber_attributes: { orgId: { value: second.organizationId } },
        type: "NON_RENEWING_PURCHASE",
      },
      new Date(now + 2_000),
    ),
  ).toEqual({
    billingStatus: "active",
    organizationId: second.organizationId,
    status: "applied",
  });

  // A renewal carrying a newer purchased_at_ms without expiration_at_ms does not inherit the prior expired end.
  const third = await registerPersonalOrg();
  const thirdSub = `app_renew_${crypto.randomUUID()}`;
  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: third.user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: thirdSub,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now - 10_000,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: third.organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now),
  );
  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: third.user.userId,
      event_timestamp_ms: now + 1_500,
      id: crypto.randomUUID(),
      original_transaction_id: thirdSub,
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      type: "EXPIRATION",
    },
    new Date(now + 1_500),
  );
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: third.user.userId,
        entitlement_ids: ["sync"],
        event_timestamp_ms: now + 5_000,
        id: crypto.randomUUID(),
        original_transaction_id: thirdSub,
        product_id: "sync_solo_monthly",
        purchased_at_ms: now + 5_000,
        store: "APP_STORE",
        type: "RENEWAL",
      },
      new Date(now + 5_000),
    ),
  ).toEqual({
    billingStatus: "active",
    organizationId: third.organizationId,
    status: "applied",
  });

  // Same-period continuation with skewed purchased_at_ms (< currentPeriodEndsAt) preserves end date.
  const fourth = await registerPersonalOrg();
  const fourthSub = `app_skew_${crypto.randomUUID()}`;
  const skewStart = now - 60_000;
  const skewEnd = now + 30 * 24 * 60 * 60 * 1_000;
  await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: fourth.user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: skewEnd,
      id: crypto.randomUUID(),
      original_transaction_id: fourthSub,
      product_id: "sync_solo_monthly",
      purchased_at_ms: skewStart,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: fourth.organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(now),
  );
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: fourth.user.userId,
        event_timestamp_ms: now + 2_000,
        id: crypto.randomUUID(),
        original_transaction_id: fourthSub,
        product_id: "sync_solo_monthly",
        purchased_at_ms: skewStart + 5_000,
        store: "APP_STORE",
        type: "UNCANCELLATION",
      },
      new Date(now + 2_000),
    ),
  ).toEqual({
    billingStatus: "active",
    organizationId: fourth.organizationId,
    status: "applied",
  });
  const [afterSkew] = await db
    .select({ currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, fourth.organizationId));
  expect(afterSkew?.currentPeriodEndsAt?.getTime()).toBe(skewEnd);

  // Delayed quarantined Stripe EXPIRATION arriving while org is disabled deletes the quarantined row.
  const fifth = await registerPersonalOrg();
  const quarantinedSubId = `sub_q_${crypto.randomUUID()}`;
  const quarantinedItemId = `si_q_${crypto.randomUUID()}`;
  await db
    .delete(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, fifth.organizationId),
    );
  await db.insert(organizationBillingStripeSeats).values({
    organizationId: fifth.organizationId,
    priceId: null,
    subscriptionId: quarantinedSubId,
    subscriptionItemId: quarantinedItemId,
  });
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerCustomerId: fifth.user.userId,
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: `app_q_${crypto.randomUUID()}`,
      status: "disabled",
    })
    .where(eq(organizationBilling.organizationId, fifth.organizationId));
  // Delayed quarantined Stripe pause/renewal on a disabled org are ignored without deleting the row; EXPIRATION deletes it.
  for (const type of ["SUBSCRIPTION_PAUSED", "RENEWAL"] as const) {
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        {
          app_user_id: fifth.user.userId,
          event_timestamp_ms: now - 6_000,
          id: crypto.randomUUID(),
          original_transaction_id: quarantinedSubId,
          store: "STRIPE",
          transaction_id: quarantinedItemId,
          type,
        },
        new Date(now),
      ),
    ).toEqual({
      reason: "Stripe event does not own the current native entitlement",
      status: "ignored",
    });
  }
  const [stillQuarantined] = await db
    .select({ id: organizationBillingStripeSeats.id })
    .from(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, fifth.organizationId),
    );
  expect(stillQuarantined).toBeDefined();
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: fifth.user.userId,
        event_timestamp_ms: now - 5_000,
        id: crypto.randomUUID(),
        original_transaction_id: quarantinedSubId,
        store: "STRIPE",
        transaction_id: quarantinedItemId,
        type: "EXPIRATION",
      },
      new Date(now),
    ),
  ).toEqual({
    reason: "Stripe event does not own the current native entitlement",
    status: "ignored",
  });
  const [remainingQuarantined] = await db
    .select({ id: organizationBillingStripeSeats.id })
    .from(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, fifth.organizationId),
    );
  expect(remainingQuarantined).toBeUndefined();
});
