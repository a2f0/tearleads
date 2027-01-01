import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBillingStripeSeats } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  registerBillingOrg,
  updateOrganizationBillingRow,
} from "../../../../test/helpers/billing/billingRouteFixtures";
import {
  expectWebhookEventUnclaimed,
  replaceStripeSeatBinding,
  seedStripeBillingAndSeats,
} from "../../../../test/helpers/billing/billingWorkflowFixtures";
import {
  expectRevenueCatApplied,
  expectUnclaimedRetry,
  laterRevenueCatEvent,
  revenuecatPurchaseEvent,
  withMutedConsoleError,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  buildNativeWebhookEvent,
  expectRevenueCatErrorAlert,
  readOrganizationBillingColumns,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { readStripeSeatRow } from "../../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import { runNativePurchaseEligibilityWorkflow } from "../nativePurchaseEligibility";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

const STRIPE_CONFLICT_REASON =
  "Native entitlement is active while a retained Stripe subscription may still bill";

function appStoreEvent(input: {
  readonly appUserId: string;
  readonly at?: number;
  readonly organizationId: string;
  readonly productId?: string;
  readonly subscriptionId?: string;
  readonly type?: string;
}) {
  return revenuecatPurchaseEvent(
    {
      appUserId: input.appUserId,
      at: input.at ?? Date.now(),
      organizationId: input.organizationId,
    },
    {
      entitlement_ids: ["sync"],
      ...(input.subscriptionId !== undefined
        ? { original_transaction_id: input.subscriptionId }
        : {}),
      ...(input.productId !== undefined ? { product_id: input.productId } : {}),
      purchased_at_ms: undefined,
      store: "APP_STORE",
      ...(input.type !== undefined ? { type: input.type } : {}),
    },
  );
}

for (const conflict of [
  { name: "active", status: "active", subscriptionId: "sub_live" },
  { name: "trialing", status: "trialing", subscriptionId: "sub_trialing" },
  { name: "item-only", status: "active", subscriptionId: null },
] as const) {
  test(`a legacy native purchase retries behind a ${conflict.name} Stripe binding`, async () => {
    const { organizationId, user: admin } = await registerBillingOrg();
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
    const event = appStoreEvent({
      appUserId: admin.userId,
      organizationId,
      productId: "sync_team_10_monthly",
      subscriptionId: `native_transaction_${conflict.name}`,
    });

    await expectRevenueCatErrorAlert(
      event,
      { reason: STRIPE_CONFLICT_REASON, status: "retry" },
      `RevenueCat paid grant ${event.id} was not applied: ${STRIPE_CONFLICT_REASON}`,
    );
    expect(await readOrganizationBillingColumns(organizationId)).toMatchObject({
      providerProductId: "price_team_5",
      status: conflict.status,
    });
    expect(await readStripeSeatRow(organizationId)).toMatchObject({
      priceId: "price_team_5",
      subscriptionId: conflict.subscriptionId,
      subscriptionItemId,
    });
    await expectWebhookEventUnclaimed(event.id);
  });
}

test("an applied Stripe expiration releases native purchase and webhook guards", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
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

  const stripeExpiration = {
    app_user_id: admin.userId,
    event_timestamp_ms: now,
    id: crypto.randomUUID(),
    original_transaction_id: subscriptionId,
    store: "STRIPE",
    transaction_id: subscriptionItemId,
    type: "EXPIRATION",
  };
  expect(
    await runRevenueCatWebhookWorkflow(db, stripeExpiration),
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
      appStoreEvent({
        appUserId: admin.userId,
        at: now + 1,
        organizationId,
        productId: "sync_solo_monthly",
        subscriptionId: `native_${crypto.randomUUID()}`,
      }),
    ),
  ).toMatchObject({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  expect(await readStripeSeatRow(organizationId)).toBeUndefined();
});

for (const eventType of ["INITIAL_PURCHASE", "RENEWAL"] as const) {
  test(`a native ${eventType.toLowerCase()} retries behind a locked Stripe identity without its seat row`, async () => {
    const { organizationId, user: admin } = await registerBillingOrg();
    const providerSubscriptionId = `sub_missing_binding_${eventType.toLowerCase()}`;
    await updateOrganizationBillingRow(organizationId, {
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "price_team_5",
      providerSubscriptionId,
      providerTransactionId: `si_missing_binding_${eventType.toLowerCase()}`,
      status: "active",
    });
    await db
      .delete(organizationBillingStripeSeats)
      .where(eq(organizationBillingStripeSeats.organizationId, organizationId));

    const event = appStoreEvent({
      appUserId: admin.userId,
      organizationId,
      productId: "sync_solo_monthly",
      subscriptionId: "native_transaction",
      type: eventType,
    });
    await expectUnclaimedRetry(event, STRIPE_CONFLICT_REASON);
    expect(await readOrganizationBillingColumns(organizationId)).toMatchObject({
      providerProductId: "price_team_5",
      providerSubscriptionId,
    });
  });
}

test("an existing native renewal is not mistaken for a new purchase", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const now = Date.now();
  const initial = buildNativeWebhookEvent({
    appUserId: admin.userId,
    at: now,
    organizationId,
    store: "APP_STORE",
    subscriptionId: "native_subscription",
  });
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
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    priceId: null,
    subscriptionId: "sub_renewal_retained",
  });
});

test("a product-less lifecycle grant cannot invent an unbound tier", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const event = appStoreEvent({
    appUserId: admin.userId,
    organizationId,
    type: "SUBSCRIPTION_EXTENDED",
  });
  await expectRevenueCatErrorAlert(
    event,
    {
      reason: "Event product is not a configured sync billing tier",
      status: "retry",
    },
    `RevenueCat paid grant ${event.id} was not applied: Event product is not a configured sync billing tier`,
  );
});

test("a rejected RevenueCat Web Billing grant alerts the operator", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const eventId = crypto.randomUUID();
  await expectRevenueCatErrorAlert(
    {
      app_user_id: admin.userId,
      event_timestamp_ms: Date.now(),
      id: eventId,
      metadata: { orgId: organizationId },
      product_id: "sync_solo_monthly",
      store: "RC_BILLING",
      type: "INITIAL_PURCHASE",
    },
    {
      reason: "RevenueCat Web Billing grants are not supported",
      status: "ignored",
    },
    `RevenueCat paid grant ${eventId} was not applied: RevenueCat Web Billing grants are not supported`,
  );
});
