import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  registerBillingOrg,
  updateOrganizationBillingRow,
} from "../../../../test/helpers/billing/billingRouteFixtures";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import {
  expectRevenueCatApplied,
  expectUnclaimedRetry,
  laterRevenueCatEvent,
  nativePlayEvent,
  readOrganizationBilling,
  withMutedConsoleError,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  applyNativePlayPurchase,
  seedMinimalStripeSeatRow,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { readStripeSeatRow } from "../../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import { runNativePurchaseEligibilityWorkflow } from "../nativePurchaseEligibility";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

const NATIVE_BINDING_CONFLICT_REASON =
  "Native event conflicts with an existing native subscription";

test("native preflight rejects a second subscription on another store", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await applyNativePlayPurchase({
    appUserId: admin.userId,
    organizationId,
    store: "APP_STORE",
    subscriptionId: "apple_subscription",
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
    await runNativePurchaseEligibilityWorkflow(
      db,
      organizationId,
      admin.userId,
      "play_store",
    ),
  ).toEqual({
    eligible: false,
    reason: "existing_subscription_conflict",
  });
});

test("a second native purchase cannot replace a live binding", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const now = Date.now();
  await applyNativePlayPurchase({
    appUserId: admin.userId,
    eventTimestamp: now,
    organizationId,
    subscriptionId: "first_subscription",
  });
  const conflicting = nativePlayEvent({
    appUserId: admin.userId,
    eventTimestamp: now + 1,
    organizationId,
    productId: "sync_team_5_monthly",
    subscriptionId: "second_subscription",
  });
  await expectUnclaimedRetry(conflicting, NATIVE_BINDING_CONFLICT_REASON);
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_solo_monthly",
    providerSubscriptionId: "first_subscription",
  });
});

test.each(["RENEWAL", "UNCANCELLATION"] as const)(
  "an unrelated %s cannot replace a disabled native binding",
  async (type) => {
    const { organizationId, user: admin } = await registerBillingOrg();
    const now = Date.now();
    const retainedSubscriptionId = `disabled_${crypto.randomUUID()}`;
    await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now,
      organizationId,
      subscriptionId: retainedSubscriptionId,
    });
    await updateOrganizationBillingRow(organizationId, { status: "disabled" });

    const conflicting = nativePlayEvent({
      appUserId: admin.userId,
      eventTimestamp: now + 1,
      organizationId,
      subscriptionId: `unrelated_${crypto.randomUUID()}`,
      type,
    });
    await expectUnclaimedRetry(conflicting, NATIVE_BINDING_CONFLICT_REASON);
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerSubscriptionId: retainedSubscriptionId,
      status: "disabled",
    });
  },
);

test.each(["INITIAL_PURCHASE", "NON_RENEWING_PURCHASE"] as const)(
  "an explicit %s can rebind a disabled native subscription",
  async (type) => {
    const { organizationId, user: admin } = await registerBillingOrg();
    const now = Date.now();
    await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now,
      organizationId,
      subscriptionId: `expired_${crypto.randomUUID()}`,
    });
    await updateOrganizationBillingRow(organizationId, { status: "disabled" });

    const replacementSubscriptionId = `replacement_${crypto.randomUUID()}`;
    await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now + 1,
      organizationId,
      productId: "sync_team_5_monthly",
      subscriptionId: replacementSubscriptionId,
      type,
    });
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerProductId: "sync_team_5_monthly",
      providerSubscriptionId: replacementSubscriptionId,
      status: "active",
    });
  },
);

test.each([
  ["product-bearing", "INITIAL_PURCHASE"],
  ["productless", "NON_RENEWING_PURCHASE"],
] as const)(
  "a tokenless %s native purchase cannot erase a live binding",
  async (identity, type) => {
    const { organizationId, user: admin } = await registerBillingOrg();
    const now = Date.now();
    const durableSubscriptionId = `durable_${crypto.randomUUID()}`;
    await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now,
      organizationId,
      subscriptionId: durableSubscriptionId,
    });
    const tokenless = nativePlayEvent({
      appUserId: admin.userId,
      eventTimestamp: now + 1,
      organizationId,
      productId: "sync_team_5_monthly",
      subscriptionId: "missing_subscription_id",
      type,
    });
    delete tokenless.original_transaction_id;
    if (identity === "productless") delete tokenless.product_id;

    await expectUnclaimedRetry(
      tokenless,
      "Native purchase is missing a subscription identifier",
    );
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: durableSubscriptionId,
    });
  },
);

test("a Play replacement-token renewal follows an accepted product change", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const now = Date.now();
  const initialToken = `initial_${crypto.randomUUID()}`;
  const replacementToken = `replacement_${crypto.randomUUID()}`;
  const initial = await applyNativePlayPurchase({
    appUserId: admin.userId,
    eventTimestamp: now,
    organizationId,
    subscriptionId: initialToken,
  });
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 1, {
      new_product_id: "sync_team_5_monthly",
      original_transaction_id: initialToken,
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );
  await seedMinimalStripeSeatRow(organizationId, {
    priceId: "price_retained",
    subscriptionId: "sub_replacement_retained",
    subscriptionItemId: "si_replacement_retained",
  });

  await withMutedConsoleError(async () => {
    const competingToken = `competing_${crypto.randomUUID()}`;
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        laterRevenueCatEvent(initial, now + 2, {
          original_transaction_id: competingToken,
          product_id: "sync_team_5_monthly",
          type: "RENEWAL",
        }),
        undefined,
        {
          revenuecat: playReplacementApiDeps({
            appUserId: admin.userId,
            predecessorSubscriptionId: initialToken,
            productId: "sync_team_5_monthly",
            replacementRevenueCatSubscriptionId: "sub_competing_play_lineage",
            replacementSubscriptionId: competingToken,
          }),
        },
      ),
    ).toEqual({
      reason: NATIVE_BINDING_CONFLICT_REASON,
      status: "retry",
    });
    await expectRevenueCatApplied(
      laterRevenueCatEvent(initial, now + 2, {
        original_transaction_id: replacementToken,
        product_id: "sync_team_5_monthly",
        type: "RENEWAL",
      }),
      organizationId,
      {
        revenuecat: playReplacementApiDeps({
          appUserId: admin.userId,
          predecessorSubscriptionId: initialToken,
          productId: "sync_team_5_monthly",
          replacementSubscriptionId: replacementToken,
        }),
      },
    );
  });
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_team_5_monthly",
    providerSubscriptionId: replacementToken,
  });
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    priceId: null,
    subscriptionId: "sub_replacement_retained",
  });
});
