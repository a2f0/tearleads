import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import {
  applyInitialRevenueCatPurchase,
  expectRevenueCatApplied,
  laterRevenueCatEvent,
  readOrganizationBilling,
  readPendingSeatCount,
  THIRTY_DAYS_MS,
  withMutedConsoleError,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  applyScheduledPlayDowngrade,
  expectRevenueCatErrorAlert,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import {
  APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON,
  PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  UNCONFIGURED_SYNC_BILLING_TIER_REASON,
} from "../../../billing/revenuecatWebhook";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

async function expectBillingProduct(
  organizationId: string,
  providerProductId: string,
  seatCount: number,
) {
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId,
    seatCount,
  });
}

function applyLater(
  session: {
    readonly initial: RevenueCatWebhookEvent;
    readonly now: number;
    readonly organizationId: string;
  },
  offsetMs: number,
  fields: Partial<RevenueCatWebhookEvent>,
  deps?: Parameters<typeof runRevenueCatWebhookWorkflow>[3],
) {
  return expectRevenueCatApplied(
    laterRevenueCatEvent(session.initial, session.now + offsetMs, fields),
    session.organizationId,
    deps,
  );
}

test("an old-product renewal preserves a scheduled native downgrade", async () => {
  const session = await applyScheduledPlayDowngrade({
    entitlement_ids: ["sync"],
    original_transaction_id: "native_deferred_downgrade",
  });
  const { admin, now, organizationId } = session;

  await expectBillingProduct(organizationId, "sync_team_10_monthly", 10);
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await applyLater(session, 2, { type: "SUBSCRIPTION_EXTENDED" });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await applyLater(session, 3, {
    expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
    type: "RENEWAL",
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await applyLater(session, THIRTY_DAYS_MS, {
    expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
    product_id: "sync_solo_monthly",
    type: "RENEWAL",
  });
  await expectBillingProduct(organizationId, "sync_solo_monthly", 1);
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a paused subscription clears its scheduled native change", async () => {
  const session = await applyScheduledPlayDowngrade({
    original_transaction_id: "paused_deferred_change",
  });
  await applyLater(session, 2, { type: "SUBSCRIPTION_PAUSED" });
  await applyLater(session, 3, {
    expiration_at_ms: session.now + 2 * THIRTY_DAYS_MS,
    type: "RENEWAL",
  });
  expect(
    await readPendingSeatCount(session.organizationId, session.admin.userId),
  ).toBeNull();
});

test("a Stripe product change is acknowledged as provider-managed", async () => {
  const change = {
    app_user_id: "cus_stripe_buyer",
    event_timestamp_ms: 1,
    id: crypto.randomUUID(),
    new_product_id: "price_team_5",
    original_transaction_id: "sub_stripe_subscription",
    product_id: "price_solo",
    store: "STRIPE",
    type: "PRODUCT_CHANGE",
  } satisfies RevenueCatWebhookEvent;

  await withMutedConsoleError(async (errorSpy) => {
    expect(await runRevenueCatWebhookWorkflow(db, change)).toEqual({
      reason: NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON,
      status: "ignored",
    });
    expect(await runRevenueCatWebhookWorkflow(db, change)).toEqual({
      status: "duplicate",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

test("an unknown product change is acknowledged with an operator alert", async () => {
  const { initial, now } = await applyInitialRevenueCatPurchase({
    new_product_id: null,
    original_transaction_id: "unknown_product_change",
    product_id: "sync_solo_monthly",
    store: "PLAY_STORE",
  });
  const change = laterRevenueCatEvent(initial, now + 1, {
    new_product_id: "sync_unknown_monthly",
    type: "PRODUCT_CHANGE",
  });

  await expectRevenueCatErrorAlert(
    change,
    { reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON, status: "ignored" },
    `RevenueCat paid product change ${change.id} was not applied: ${UNCONFIGURED_SYNC_BILLING_TIER_REASON}`,
  );
  expect(await runRevenueCatWebhookWorkflow(db, change)).toEqual({
    status: "duplicate",
  });
});

test("a Play upgrade settles from its effective purchase event", async () => {
  const session = await applyInitialRevenueCatPurchase({
    entitlement_ids: ["sync"],
    original_transaction_id: "native_immediate_upgrade",
    product_id: "sync_solo_monthly",
    store: "PLAY_STORE",
  });
  const { admin, initial, now, organizationId } = session;

  await withMutedConsoleError(async (errorSpy) => {
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        laterRevenueCatEvent(initial, now + 2, {
          new_product_id: null,
          original_transaction_id: "native_immediate_upgrade",
          type: "PRODUCT_CHANGE",
        }),
      ),
    ).toEqual({
      reason: PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
      status: "ignored",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
  await expectBillingProduct(organizationId, "sync_solo_monthly", 1);
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();

  // RevenueCat does not guarantee that this effective purchase has a later
  // timestamp than its informational PRODUCT_CHANGE.
  await applyLater(
    session,
    1,
    {
      original_transaction_id: "replacement_play_token",
      product_id: "sync_team_5_monthly",
    },
    {
      revenuecat: playReplacementApiDeps({
        appUserId: admin.userId,
        predecessorSubscriptionId: "native_immediate_upgrade",
        productId: "sync_team_5_monthly",
        replacementSubscriptionId: "replacement_play_token",
      }),
    },
  );
  await expectBillingProduct(organizationId, "sync_team_5_monthly", 5);
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("an Apple upgrade is not blocked by its newer schedule marker", async () => {
  const session = await applyInitialRevenueCatPurchase({
    original_transaction_id: "apple_upgrade",
    product_id: "sync_solo_monthly",
    store: "APP_STORE",
  });
  const missingDestination = laterRevenueCatEvent(
    session.initial,
    session.now + 1,
    { new_product_id: null, type: "PRODUCT_CHANGE" },
  );
  await expectRevenueCatErrorAlert(
    missingDestination,
    {
      reason: APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
      status: "ignored",
    },
    `RevenueCat paid product change ${missingDestination.id} was not applied: ${APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON}`,
  );
  await applyLater(session, 3, {
    new_product_id: "sync_team_5_monthly",
    type: "PRODUCT_CHANGE",
  });
  await applyLater(session, 2, {
    product_id: "sync_team_5_monthly",
    type: "RENEWAL",
  });
  await expectBillingProduct(session.organizationId, "sync_team_5_monthly", 5);
});

test("expiration and a new purchase clear an old scheduled change", async () => {
  const session = await applyScheduledPlayDowngrade({
    original_transaction_id: "expired_subscription",
  });
  await applyLater(session, 2, { type: "EXPIRATION" });
  await applyLater(session, 3, { product_id: "sync_team_5_monthly" });
  await expectBillingProduct(session.organizationId, "sync_team_5_monthly", 5);
  expect(
    await readPendingSeatCount(session.organizationId, session.admin.userId),
  ).toBeNull();
});

test("a promotional product-less renewal reuses its bound product", async () => {
  const session = await applyInitialRevenueCatPurchase({
    entitlement_ids: ["sync"],
    original_transaction_id: "promotional_renewal",
    product_id: "sync_team_5_monthly",
    store: "PROMOTIONAL",
  });

  await applyLater(session, THIRTY_DAYS_MS, {
    expiration_at_ms: session.now + 2 * THIRTY_DAYS_MS,
    product_id: null,
    type: "RENEWAL",
  });
  await expectBillingProduct(
    session.organizationId,
    "promotional:sync_team_5_monthly",
    5,
  );
});
