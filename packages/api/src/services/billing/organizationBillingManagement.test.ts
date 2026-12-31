import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { workersFetch } from "../../../test/helpers/workersFetch";
import { runRevenueCatWebhookWorkflow } from "../../workflows/billing/revenuecat/revenuecatWebhook";
import { getDefaultApiServiceRuntime } from "../runtime";
import {
  claimNativeOrganizationSubscription,
  getOrganizationBillingManagementUrl,
} from "./organizationBilling";
import { OrganizationBillingProviderUnavailableError } from "./organizationBillingErrors";

test("a promotional grant retains its RevenueCat management path", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "promotional:sync_team_5_monthly",
      providerSubscriptionId: "promo-sub-1",
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  const result = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    {
      revenueCat: {
        env: {
          REVENUECAT_PROJECT_ID: "proj_test",
          REVENUECAT_V2_SECRET_KEY: "sk_test",
        },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  gives_access: true,
                  management_url: "https://provider.example/manage",
                  store_subscription_identifier: "promo-sub-1",
                },
              ],
            }),
          )) as unknown as typeof fetch,
      },
    },
  );

  expect(result).toEqual({ managementUrl: "https://provider.example/manage" });
});

test("native Play claim returns 503 provider unavailable during replacement search lag", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await setTestOrganizationBillingLocal(organizationId);
  const now = Date.now();
  const oldToken = `GPA.claim-old-${crypto.randomUUID()}`;
  const newToken = `GPA.claim-new-${crypto.randomUUID()}`;

  await runRevenueCatWebhookWorkflow(db, {
    app_user_id: admin.userId,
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
    app_user_id: admin.userId,
    event_timestamp_ms: now + 1_000,
    id: crypto.randomUUID(),
    new_product_id: "sync_solo_monthly",
    original_transaction_id: oldToken,
    product_id: "sync_team_5_monthly",
    store: "PLAY_STORE",
    type: "PRODUCT_CHANGE",
  });
  await db
    .update(organizationBilling)
    .set({ nativeRestoreUserId: admin.userId })
    .where(eq(organizationBilling.organizationId, organizationId));

  const fetchImpl = workersFetch(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes(`/customers/${admin.userId}/subscriptions`)) {
      return Response.json({
        items: [
          {
            current_period_ends_at: new Date(
              now + 60 * 24 * 60 * 60 * 1_000,
            ).toISOString(),
            current_period_starts_at: new Date(now).toISOString(),
            customer_id: admin.userId,
            environment: "production",
            gives_access: true,
            id: "sub_rc_new",
            product_id: "prod_solo",
            store: "play_store",
            store_subscription_identifier: newToken,
          },
        ],
      });
    }
    if (url.pathname.endsWith("/products/prod_solo")) {
      return Response.json({ store_identifier: "sync_solo_monthly" });
    }
    // Subscription identifier search lags and returns empty items -> unverified.
    return Response.json({ items: [] });
  });

  await expect(
    claimNativeOrganizationSubscription(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
      "play_store",
      {
        env: {
          REVENUECAT_PROJECT_ID: "proj_test",
          REVENUECAT_V2_SECRET_KEY: "sk_test",
        },
        fetchImpl,
      },
    ),
  ).rejects.toBeInstanceOf(OrganizationBillingProviderUnavailableError);
});
