import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { playReplacementApiDeps } from "../../../test/helpers/revenuecatPlayReplacement";
import {
  applyInitialRevenueCatPurchase,
  expectRevenueCatApplied,
  laterRevenueCatEvent,
  readOrganizationBilling,
  readPendingSeatCount,
  THIRTY_DAYS_MS,
  withMutedConsoleError,
} from "../../../test/helpers/revenuecatWebhook";
import {
  APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON,
  PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  UNCONFIGURED_SYNC_BILLING_TIER_REASON,
} from "../../billing/revenuecatWebhook";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

test("an old-product renewal preserves a scheduled native downgrade", async () => {
  const { admin, initial, now, organizationId } =
    await applyInitialRevenueCatPurchase({
      entitlement_ids: ["sync"],
      original_transaction_id: "native_deferred_downgrade",
      product_id: "sync_team_10_monthly",
      store: "PLAY_STORE",
    });

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 1, {
      new_product_id: "sync_solo_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_team_10_monthly",
    seatCount: 10,
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, { type: "SUBSCRIPTION_EXTENDED" }),
    organizationId,
  );
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 3, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + THIRTY_DAYS_MS, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      product_id: "sync_solo_monthly",
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_solo_monthly",
    seatCount: 1,
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a paused subscription clears its scheduled native change", async () => {
  const { admin, initial, now, organizationId } =
    await applyInitialRevenueCatPurchase({
      original_transaction_id: "paused_deferred_change",
      product_id: "sync_team_10_monthly",
      store: "PLAY_STORE",
    });
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 1, {
      new_product_id: "sync_solo_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, { type: "SUBSCRIPTION_PAUSED" }),
    organizationId,
  );
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 3, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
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

  await withMutedConsoleError(async (errorSpy) => {
    expect(await runRevenueCatWebhookWorkflow(db, change)).toEqual({
      reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON,
      status: "ignored",
    });
    expect(await runRevenueCatWebhookWorkflow(db, change)).toEqual({
      status: "duplicate",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid product change ${change.id} was not applied: ${UNCONFIGURED_SYNC_BILLING_TIER_REASON}`,
    );
  });
});

test("a Play upgrade settles from its effective purchase event", async () => {
  const { admin, initial, now, organizationId } =
    await applyInitialRevenueCatPurchase({
      entitlement_ids: ["sync"],
      original_transaction_id: "native_immediate_upgrade",
      product_id: "sync_solo_monthly",
      store: "PLAY_STORE",
    });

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
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_solo_monthly",
    seatCount: 1,
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();

  await expectRevenueCatApplied(
    // RevenueCat does not guarantee that this effective purchase has a later
    // timestamp than its informational PRODUCT_CHANGE.
    laterRevenueCatEvent(initial, now + 1, {
      original_transaction_id: "replacement_play_token",
      product_id: "sync_team_5_monthly",
    }),
    organizationId,
    {
      revenuecat: playReplacementApiDeps({
        appUserId: admin.userId,
        predecessorSubscriptionId: "native_immediate_upgrade",
        productId: "sync_team_5_monthly",
        replacementSubscriptionId: "replacement_play_token",
      }),
    },
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_team_5_monthly",
    seatCount: 5,
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("an Apple upgrade is not blocked by its newer schedule marker", async () => {
  const { initial, now, organizationId } = await applyInitialRevenueCatPurchase(
    {
      original_transaction_id: "apple_upgrade",
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
    },
  );
  const missingDestination = laterRevenueCatEvent(initial, now + 1, {
    new_product_id: null,
    type: "PRODUCT_CHANGE",
  });
  await withMutedConsoleError(async (errorSpy) => {
    expect(await runRevenueCatWebhookWorkflow(db, missingDestination)).toEqual({
      reason: APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
      status: "ignored",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid product change ${missingDestination.id} was not applied: ${APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON}`,
    );
  });
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 3, {
      new_product_id: "sync_team_5_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, {
      product_id: "sync_team_5_monthly",
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_team_5_monthly",
    seatCount: 5,
  });
});

test("expiration and a new purchase clear an old scheduled change", async () => {
  const { admin, initial, now, organizationId } =
    await applyInitialRevenueCatPurchase({
      original_transaction_id: "expired_subscription",
      product_id: "sync_team_10_monthly",
      store: "PLAY_STORE",
    });
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 1, {
      new_product_id: "sync_solo_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, { type: "EXPIRATION" }),
    organizationId,
  );
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 3, {
      product_id: "sync_team_5_monthly",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_team_5_monthly",
    seatCount: 5,
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a promotional product-less renewal reuses its bound product", async () => {
  const { initial, now, organizationId } = await applyInitialRevenueCatPurchase(
    {
      entitlement_ids: ["sync"],
      original_transaction_id: "promotional_renewal",
      product_id: "sync_team_5_monthly",
      store: "PROMOTIONAL",
    },
  );

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + THIRTY_DAYS_MS, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      product_id: null,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "promotional:sync_team_5_monthly",
    seatCount: 5,
  });
});
