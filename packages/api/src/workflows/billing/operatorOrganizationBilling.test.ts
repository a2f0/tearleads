import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { and, eq } from "drizzle-orm";
import { testOperatorOrganization } from "../../../test/helpers/auth/rootOperator";
import { OPERATOR_ORGANIZATION_BILLING_REASON } from "./operatorOrganizationBilling";
import { runRevenueCatWebhookWorkflow } from "./revenuecat/revenuecatWebhook";
import { runBindOrganizationStripeSeatsWorkflow } from "./stripe/stripeSeatState";

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

function readEntitlement(organizationId: string) {
  return db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      provider: organizationBilling.provider,
      providerProductId: organizationBilling.providerProductId,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
}

test("store and promotional grants leave the operator organization's entitlement alone", async () => {
  const { admin, organizationId } = await testOperatorOrganization();
  const before = await readEntitlement(organizationId);
  const now = Date.now();
  for (const store of ["PLAY_STORE", "PROMOTIONAL"]) {
    const event: RevenueCatWebhookEvent = {
      app_user_id: admin.userId,
      event_timestamp_ms: now,
      expiration_at_ms: now + PERIOD_MS,
      id: crypto.randomUUID(),
      original_transaction_id: `operator_${crypto.randomUUID()}`,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store,
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    };

    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
      reason: OPERATOR_ORGANIZATION_BILLING_REASON,
      status: "ignored",
    });
  }
  expect(await readEntitlement(organizationId)).toEqual(before);
});

test("a Stripe subscription paid for the operator organization is not bound to it", async () => {
  const { organizationId } = await testOperatorOrganization();
  const before = await readEntitlement(organizationId);
  const subscriptionId = `sub_${crypto.randomUUID()}`;

  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, {
      billingPeriodEndsAt: new Date(Date.now() + PERIOD_MS),
      billingPeriodStartsAt: new Date(),
      customerId: "cus_operator",
      organizationId,
      priceId: "price_solo",
      seatQuantity: 1,
      subscriptionId,
      subscriptionItemId: `si_${crypto.randomUUID()}`,
    }),
  ).toEqual({ status: "stale" });
  expect(
    await db
      .select({ id: organizationBillingStripeSeats.id })
      .from(organizationBillingStripeSeats)
      .where(
        and(
          eq(organizationBillingStripeSeats.organizationId, organizationId),
          eq(organizationBillingStripeSeats.subscriptionId, subscriptionId),
        ),
      ),
  ).toEqual([]);
  expect(await readEntitlement(organizationId)).toEqual(before);
});
