import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  expectWebhookEventUnclaimed,
  replaceStripeSeatBinding,
  seedStripeBillingAndSeats,
} from "../../../test/helpers/billingWorkflowFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import {
  expectRevenueCatApplied,
  expectUnclaimedRetry,
  laterRevenueCatEvent,
  revenuecatPurchaseEvent,
  withMutedConsoleError,
} from "../../../test/helpers/revenuecatWebhook";
import { runNativePurchaseEligibilityWorkflow } from "./nativePurchaseEligibility";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

const STRIPE_CONFLICT_REASON =
  "Native entitlement is active while a retained Stripe subscription may still bill";

for (const conflict of [
  { name: "active", status: "active", subscriptionId: "sub_live" },
  { name: "trialing", status: "trialing", subscriptionId: "sub_trialing" },
  { name: "item-only", status: "active", subscriptionId: null },
] as const) {
  test(`a legacy native purchase retries behind a ${conflict.name} Stripe binding`, async () => {
    const admin = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(admin);
    const subscriptionItemId = `si_${conflict.name.replace("-", "_")}`;
    await seedStripeBillingAndSeats({
      billing: {
        providerCustomerId: admin.userId,
        providerProductId: "price_team_5",
        providerSubscriptionId: subscriptionItemId,
        status: conflict.status,
      },
      organizationId,
      seats: {
        priceId: "price_team_5",
        subscriptionId: conflict.subscriptionId,
        subscriptionItemId,
      },
    });
    const event = revenuecatPurchaseEvent(
      { appUserId: admin.userId, at: Date.now(), organizationId },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: `native_transaction_${conflict.name}`,
        product_id: "sync_team_10_monthly",
        purchased_at_ms: undefined,
        store: "APP_STORE",
      },
    );

    await withMutedConsoleError(async (errorSpy) => {
      expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
        reason: STRIPE_CONFLICT_REASON,
        status: "retry",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        `RevenueCat paid grant ${event.id} was not applied: ${STRIPE_CONFLICT_REASON}`,
      );
    });
    const [billing] = await db
      .select({
        providerProductId: organizationBilling.providerProductId,
        status: organizationBilling.status,
      })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId));
    expect(billing).toEqual({
      providerProductId: "price_team_5",
      status: conflict.status,
    });
    const [retainedBinding] = await db
      .select({
        priceId: organizationBillingStripeSeats.priceId,
        subscriptionId: organizationBillingStripeSeats.subscriptionId,
        subscriptionItemId: organizationBillingStripeSeats.subscriptionItemId,
      })
      .from(organizationBillingStripeSeats)
      .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
    expect(retainedBinding).toEqual({
      priceId: "price_team_5",
      subscriptionId: conflict.subscriptionId,
      subscriptionItemId,
    });
    await expectWebhookEventUnclaimed(event.id);
  });
}

test("an applied Stripe expiration releases native purchase and webhook guards", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const subscriptionId = `sub_expired_${crypto.randomUUID()}`;
  const subscriptionItemId = `si_expired_${crypto.randomUUID()}`;
  const now = Date.now();
  await seedStripeBillingAndSeats({
    billing: {
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "price_team_5",
      providerSubscriptionId: subscriptionItemId,
      providerTransactionId: subscriptionId,
      status: "active",
    },
    organizationId,
    seats: {
      priceId: "price_team_5",
      subscriptionId,
      subscriptionItemId,
    },
  });

  expect(
    await runRevenueCatWebhookWorkflow(db, {
      app_user_id: admin.userId,
      event_timestamp_ms: now,
      id: crypto.randomUUID(),
      original_transaction_id: subscriptionId,
      store: "STRIPE",
      transaction_id: subscriptionItemId,
      type: "EXPIRATION",
    }),
  ).toMatchObject({
    billingStatus: "disabled",
    organizationId,
    status: "applied",
  });
  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      organizationId,
      admin.userId,
      "app_store",
    ),
  ).toEqual({ eligible: true, reason: null });

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      revenuecatPurchaseEvent(
        { appUserId: admin.userId, at: now + 1, organizationId },
        {
          entitlement_ids: ["sync"],
          original_transaction_id: `native_${crypto.randomUUID()}`,
          product_id: "sync_solo_monthly",
          purchased_at_ms: undefined,
          store: "APP_STORE",
        },
      ),
    ),
  ).toMatchObject({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  const [retainedBinding] = await db
    .select({ organizationId: organizationBillingStripeSeats.organizationId })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(retainedBinding).toBeUndefined();
});

for (const eventType of ["INITIAL_PURCHASE", "RENEWAL"] as const) {
  test(`a native ${eventType.toLowerCase()} retries behind a locked Stripe identity without its seat row`, async () => {
    const admin = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(admin);
    const providerSubscriptionId = `sub_missing_binding_${eventType.toLowerCase()}`;
    await db
      .update(organizationBilling)
      .set({
        provider: "revenuecat",
        providerCustomerId: admin.userId,
        providerProductId: "price_team_5",
        providerSubscriptionId,
        providerTransactionId: `si_missing_binding_${eventType.toLowerCase()}`,
        status: "active",
      })
      .where(eq(organizationBilling.organizationId, organizationId));
    await db
      .delete(organizationBillingStripeSeats)
      .where(eq(organizationBillingStripeSeats.organizationId, organizationId));

    const event = revenuecatPurchaseEvent(
      { appUserId: admin.userId, at: Date.now(), organizationId },
      {
        entitlement_ids: ["sync"],
        original_transaction_id: "native_transaction",
        product_id: "sync_solo_monthly",
        purchased_at_ms: undefined,
        store: "APP_STORE",
        type: eventType,
      },
    );
    await expectUnclaimedRetry(event, STRIPE_CONFLICT_REASON);
    const [billing] = await db
      .select({
        providerProductId: organizationBilling.providerProductId,
        providerSubscriptionId: organizationBilling.providerSubscriptionId,
      })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId));
    expect(billing).toEqual({
      providerProductId: "price_team_5",
      providerSubscriptionId,
    });
  });
}

test("an existing native renewal is not mistaken for a new purchase", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const now = Date.now();
  const initial = revenuecatPurchaseEvent(
    { appUserId: admin.userId, at: now, organizationId },
    {
      entitlement_ids: ["sync"],
      original_transaction_id: "native_subscription",
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
    },
  );
  await expectRevenueCatApplied(initial, organizationId);
  await replaceStripeSeatBinding(organizationId, {
    priceId: "price_retained",
    subscriptionId: "sub_renewal_retained",
    subscriptionItemId: "si_renewal_retained",
  });
  const renewal = laterRevenueCatEvent(initial, now + 1, { type: "RENEWAL" });

  await withMutedConsoleError(async (errorSpy) => {
    await expectRevenueCatApplied(renewal, organizationId);
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid grant ${renewal.id} requires attention: ${STRIPE_CONFLICT_REASON}`,
    );
  });
  const [binding] = await db
    .select({
      priceId: organizationBillingStripeSeats.priceId,
      subscriptionId: organizationBillingStripeSeats.subscriptionId,
    })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(binding).toEqual({
    priceId: null,
    subscriptionId: "sub_renewal_retained",
  });
});

test("a product-less lifecycle grant cannot invent an unbound tier", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const event = revenuecatPurchaseEvent(
    { appUserId: admin.userId, at: Date.now(), organizationId },
    {
      entitlement_ids: ["sync"],
      purchased_at_ms: undefined,
      store: "APP_STORE",
      type: "SUBSCRIPTION_EXTENDED",
    },
  );
  await withMutedConsoleError(async (errorSpy) => {
    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
      reason: "Event product is not a configured sync billing tier",
      status: "retry",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid grant ${event.id} was not applied: Event product is not a configured sync billing tier`,
    );
  });
});

test("a rejected RevenueCat Web Billing grant alerts the operator", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const eventId = crypto.randomUUID();
  await withMutedConsoleError(async (errorSpy) => {
    const outcome = await runRevenueCatWebhookWorkflow(db, {
      app_user_id: admin.userId,
      event_timestamp_ms: Date.now(),
      id: eventId,
      metadata: { orgId: organizationId },
      product_id: "sync_solo_monthly",
      store: "RC_BILLING",
      type: "INITIAL_PURCHASE",
    });
    expect(outcome).toEqual({
      reason: "RevenueCat Web Billing grants are not supported",
      status: "ignored",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid grant ${eventId} was not applied: RevenueCat Web Billing grants are not supported`,
    );
  });
});
