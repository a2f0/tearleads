import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { registerLocalPersonalOrg } from "../../../../test/helpers/billing/billingWorkflowFixtures";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import {
  laterRevenueCatEvent,
  THIRTY_DAYS_MS,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  buildNativeWebhookEvent,
  laterBareRevenueCatEvent,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { workersFetch } from "../../../../test/helpers/workersFetch";
import { resolveVerifiedWebhookPlayReplacement } from "./revenuecatPlayReplacement";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

test("Play replacement retries on unindexed search lag and releases distinct subscriptions", async () => {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const now = Date.now();
  const oldToken = `GPA.lag-old-${crypto.randomUUID()}`;
  const newToken = `GPA.lag-new-${crypto.randomUUID()}`;

  const initial = buildNativeWebhookEvent({
    appUserId: user.userId,
    at: now,
    organizationId,
    productId: "sync_team_5_monthly",
    store: "PLAY_STORE",
    subscriptionId: oldToken,
  });
  await runRevenueCatWebhookWorkflow(db, initial);
  await runRevenueCatWebhookWorkflow(
    db,
    laterBareRevenueCatEvent(initial, now + 1_000, {
      new_product_id: "sync_solo_monthly",
      type: "PRODUCT_CHANGE",
    }),
  );

  // Unindexed search lag retries instead of falling back to bootstrap routing.
  const unindexedOutcome = await runRevenueCatWebhookWorkflow(
    db,
    laterRevenueCatEvent(initial, now + 2_000, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      original_transaction_id: newToken,
      product_id: "sync_solo_monthly",
      type: "INITIAL_PURCHASE",
    }),
    new Date(now + 2_000),
    {
      revenuecat: {
        env: {
          REVENUECAT_PROJECT_ID: "proj_lag",
          REVENUECAT_V2_SECRET_KEY: "sk_lag",
        },
        fetchImpl: workersFetch(async () => Response.json({ items: [] })),
      },
    },
  );
  expect(unindexedOutcome).toEqual({
    reason: "RevenueCat could not verify Play replacement lineage",
    status: "retry",
  });

  // Definitively distinct subscriptions (previous.id !== current.id) do not deadlock.
  const distinctResolution = await resolveVerifiedWebhookPlayReplacement({
    db,
    deps: playReplacementApiDeps({
      appUserId: user.userId,
      predecessorSubscriptionId: oldToken,
      productId: "sync_solo_monthly",
      replacementRevenueCatSubscriptionId: "sub_distinct_other",
      replacementSubscriptionId: newToken,
    }),
    event: laterRevenueCatEvent(initial, now + 3_000, {
      original_transaction_id: newToken,
      product_id: "sync_solo_monthly",
      subscriber_attributes: undefined,
      type: "INITIAL_PURCHASE",
    }),
  });
  expect(distinctResolution).toBeNull();

  // If predecessor EXPIRATION lands first, a verified replacement RENEWAL still settles on the disabled org.
  await runRevenueCatWebhookWorkflow(
    db,
    laterBareRevenueCatEvent(initial, now + 4_000, { type: "EXPIRATION" }),
  );
  const replacementToken = `GPA.repl-${crypto.randomUUID()}`;
  const replacementRenewal = await runRevenueCatWebhookWorkflow(
    db,
    laterRevenueCatEvent(initial, now + 5_000, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      original_transaction_id: replacementToken,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now + 5_000,
      subscriber_attributes: undefined,
      type: "RENEWAL",
    }),
    new Date(now + 5_000),
    {
      revenuecat: playReplacementApiDeps({
        appUserId: user.userId,
        predecessorSubscriptionId: oldToken,
        productId: "sync_solo_monthly",
        replacementSubscriptionId: replacementToken,
      }),
    },
  );
  expect(replacementRenewal).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});
