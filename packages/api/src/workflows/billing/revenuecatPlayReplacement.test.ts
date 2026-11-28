import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { playReplacementApiDeps } from "../../../test/helpers/revenuecatPlayReplacement";
import { workersFetch } from "../../../test/helpers/workersFetch";
import { resolveVerifiedWebhookPlayReplacement } from "./revenuecatPlayReplacement";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

test("Play replacement retries on unindexed search lag and releases distinct subscriptions", async () => {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  const now = Date.now();
  const oldToken = `GPA.lag-old-${crypto.randomUUID()}`;
  const newToken = `GPA.lag-new-${crypto.randomUUID()}`;

  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now,
    expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
    id: crypto.randomUUID(),
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    purchased_at_ms: now,
    store: "PLAY_STORE",
    subscriber_attributes: { orgId: { value: organizationId } },
    type: "INITIAL_PURCHASE",
  });
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now + 1_000,
    id: crypto.randomUUID(),
    new_product_id: "sync_solo_monthly",
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    store: "PLAY_STORE",
    type: "PRODUCT_CHANGE",
  });

  // Unindexed search lag retries instead of falling back to bootstrap routing.
  const unindexedOutcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 2_000,
      expiration_at_ms: now + 60 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: newToken,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now + 2_000,
      store: "PLAY_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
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
    event: {
      app_user_id: user.userId,
      event_timestamp_ms: now + 3_000,
      id: crypto.randomUUID(),
      original_transaction_id: newToken,
      product_id: "sync_solo_monthly",
      store: "PLAY_STORE",
      type: "INITIAL_PURCHASE",
    },
  });
  expect(distinctResolution).toBeNull();

  // If predecessor EXPIRATION lands first, a verified replacement RENEWAL still settles on the disabled org.
  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: user.userId,
    event_timestamp_ms: now + 4_000,
    id: crypto.randomUUID(),
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    store: "PLAY_STORE",
    type: "EXPIRATION",
  });
  const replacementToken = `GPA.repl-${crypto.randomUUID()}`;
  const replacementRenewal = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      event_timestamp_ms: now + 5_000,
      expiration_at_ms: now + 60 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: replacementToken,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now + 5_000,
      store: "PLAY_STORE",
      type: "RENEWAL",
    },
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
