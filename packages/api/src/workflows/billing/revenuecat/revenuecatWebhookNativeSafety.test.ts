import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { updateOrganizationBillingRow } from "../../../../test/helpers/billing/billingRouteFixtures";
import {
  expectWebhookEventUnclaimed,
  registerLocalPersonalOrg,
  replaceStripeSeatBinding,
} from "../../../../test/helpers/billing/billingWorkflowFixtures";
import { withMutedConsoleError } from "../../../../test/helpers/billing/revenuecatWebhook";
import { buildNativeWebhookEvent } from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { readStripeSeatRow } from "../../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import { UNCONFIGURED_SYNC_BILLING_TIER_REASON } from "../../../billing/revenuecatWebhook";
import { runNativePurchaseEligibilityWorkflow } from "../nativePurchaseEligibility";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

function nativeGrant(
  org: {
    readonly organizationId: string;
    readonly user: { readonly userId: string };
  },
  input: {
    readonly eventId?: string;
    readonly productId: string;
    readonly store: string;
  },
) {
  const eventId = input.eventId ?? crypto.randomUUID();
  return buildNativeWebhookEvent({
    appUserId: org.user.userId,
    eventId,
    organizationId: org.organizationId,
    productId: input.productId,
    store: input.store,
    subscriptionId: `native_${eventId}`,
  });
}

test("an unconfigured paid native product remains unclaimed for retry", async () => {
  const org = await registerLocalPersonalOrg();
  const event = nativeGrant(org, {
    productId: "sync_future_tier_monthly",
    store: "APP_STORE",
  });

  const expected = {
    status: "retry" as const,
    reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON,
  };
  await withMutedConsoleError(async () => {
    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual(expected);
    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual(expected);
  });
  await expectWebhookEventUnclaimed(event.id);
});

test("an unknown-store purchase retries behind a retained Stripe binding", async () => {
  const org = await registerLocalPersonalOrg();
  await replaceStripeSeatBinding(org.organizationId, {
    priceId: "price_retained",
    subscriptionId: "sub_retained",
    subscriptionItemId: "si_retained",
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    nativeGrant(org, {
      productId: "sync_solo_monthly",
      store: "FUTURE_STORE",
    }),
  );
  expect(outcome).toEqual({
    status: "retry",
    reason:
      "Native entitlement is active while a retained Stripe subscription may still bill",
  });
  expect((await readStripeSeatRow(org.organizationId))?.subscriptionId).toBe(
    "sub_retained",
  );
});

test("a webhook revalidates a web checkout started after native preflight", async () => {
  const org = await registerLocalPersonalOrg();
  expect(
    await runNativePurchaseEligibilityWorkflow(
      db,
      org.organizationId,
      org.user.userId,
      "app_store",
    ),
  ).toEqual({ eligible: true, reason: null });

  const now = new Date();
  await updateOrganizationBillingRow(org.organizationId, {
    checkoutAttemptExpiresAt: new Date(now.getTime() + 60_000),
    checkoutAttemptId: crypto.randomUUID(),
  });
  const event = nativeGrant(org, {
    productId: "sync_solo_monthly",
    store: "APP_STORE",
  });
  await withMutedConsoleError(async () => {
    expect(await runRevenueCatWebhookWorkflow(db, event, now)).toEqual({
      status: "retry",
      reason: "Native purchase conflicts with an active web checkout",
    });
  });
  await expectWebhookEventUnclaimed(event.id);

  await updateOrganizationBillingRow(org.organizationId, {
    checkoutAttemptExpiresAt: new Date(now.getTime() - 1),
  });
  expect(await runRevenueCatWebhookWorkflow(db, event, now)).toEqual({
    billingStatus: "active",
    organizationId: org.organizationId,
    status: "applied",
  });
});
