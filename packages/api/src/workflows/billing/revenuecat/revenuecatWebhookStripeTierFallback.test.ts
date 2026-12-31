import { expect, test } from "bun:test";
import { registerBillingOrg } from "../../../../test/helpers/billing/billingRouteFixtures";
import { seedStripeBillingAndSeats } from "../../../../test/helpers/billing/billingWorkflowFixtures";
import { THIRTY_DAYS_MS } from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  expectRevenueCatErrorAlert,
  readOrganizationBillingColumns,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";

test("a rotated Stripe price renews at its locked fixed-tier capacity", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const subscriptionId = `sub_rotated_${organizationId}`;
  const subscriptionItemId = `si_rotated_${organizationId}`;
  await seedStripeBillingAndSeats({
    billing: {
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "price_rotated",
      providerSubscriptionId: subscriptionId,
      seatCount: 5,
      status: "active",
    },
    organizationId,
    seats: {
      priceId: "price_rotated",
      subscriptionId,
      subscriptionItemId,
    },
  });
  const eventId = crypto.randomUUID();
  const expirationAtMs = Date.now() + THIRTY_DAYS_MS;

  await expectRevenueCatErrorAlert(
    {
      app_user_id: admin.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: Date.now(),
      expiration_at_ms: expirationAtMs,
      id: eventId,
      original_transaction_id: subscriptionId,
      product_id: "prod_sync",
      store: "STRIPE",
      type: "RENEWAL",
    },
    {
      billingStatus: "active",
      organizationId,
      status: "applied",
    },
    `RevenueCat paid grant ${eventId} requires attention: Stripe subscription tier could not be resolved; preserving the locked billing tier`,
  );

  expect(await readOrganizationBillingColumns(organizationId)).toMatchObject({
    currentPeriodEndsAt: new Date(expirationAtMs),
    providerProductId: "price_rotated",
    seatCount: 5,
  });
});
