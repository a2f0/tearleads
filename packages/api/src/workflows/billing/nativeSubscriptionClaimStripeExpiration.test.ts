import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBillingStripeSeats } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { updateOrganizationBillingRow } from "../../../test/helpers/billing/billingRouteFixtures";
import { registerPersonalOrganization } from "../../../test/helpers/billing/revenuecatTransferFixtures";
import { readOrganizationBillingColumns } from "../../../test/helpers/billing/revenuecatWorkflowFixtures";
import {
  buildNativeClaimSubscription,
  claimNativeSubscription,
} from "../../../test/helpers/billing/stripeWorkflowFixtures";
import { runRevenueCatWebhookWorkflow } from "./revenuecat/revenuecatWebhook";

test("claims native billing after an applied Stripe expiration", async () => {
  const { organizationId, user } = await registerPersonalOrganization();
  const subscriptionId = `sub_expired_${crypto.randomUUID()}`;
  const subscriptionItemId = `si_expired_${crypto.randomUUID()}`;
  const now = Date.now();
  await updateOrganizationBillingRow(organizationId, {
    provider: "revenuecat",
    providerCustomerId: user.userId,
    providerProductId: "price_team_5",
    providerSubscriptionId: subscriptionItemId,
    providerTransactionId: subscriptionId,
    status: "active",
  });
  await db
    .update(organizationBillingStripeSeats)
    .set({
      priceId: "price_team_5",
      subscriptionId,
      subscriptionItemId,
    })
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(
    await runRevenueCatWebhookWorkflow(db, {
      app_user_id: user.userId,
      event_timestamp_ms: now,
      id: crypto.randomUUID(),
      original_transaction_id: subscriptionId,
      store: "STRIPE",
      transaction_id: subscriptionItemId,
      type: "EXPIRATION",
    }),
  ).toMatchObject({ billingStatus: "disabled", status: "applied" });

  const nativeSubscription = buildNativeClaimSubscription(
    `GPA.${crypto.randomUUID()}`,
  );
  await expect(
    claimNativeSubscription({
      appUserId: user.userId,
      organizationId,
      subscription: nativeSubscription,
    }),
  ).resolves.toEqual({ duplicate: false, sourceOrganizationId: null });
  expect(await readOrganizationBillingColumns(organizationId)).toMatchObject({
    providerSubscriptionId: nativeSubscription.subscriptionId,
    status: "active",
  });
  const [stripeBinding] = await db
    .select({ organizationId: organizationBillingStripeSeats.organizationId })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(stripeBinding).toBeUndefined();
});
