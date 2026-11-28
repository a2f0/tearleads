import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { revenuecatWebhookEvents } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { workersFetch } from "../../../test/helpers/workersFetch";
import { processRevenueCatWebhook } from "../../services/billing/revenuecatWebhook";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { runRevenueCatWebhookWorkflow } from "../../workflows/billing/revenuecatWebhook";
import { createRevenueCatWebhookRoute } from "./revenuecatWebhook";

const TEST_AUTH = "Bearer test-rc-hardening-secret";
const WEBHOOK_AUTH_ENV = "REVENUECAT_WEBHOOK_AUTH_HEADER";

async function registerPersonalOrg() {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  return { organizationId, user };
}

test("webhook route accepts nullable entitlement_ids/subscriber_attributes and rejects blank ids", async () => {
  const previousAuth = process.env[WEBHOOK_AUTH_ENV];
  process.env[WEBHOOK_AUTH_ENV] = TEST_AUTH;
  try {
    const app = createRevenueCatWebhookRoute(getDefaultApiServiceRuntime());
    const { organizationId, user } = await registerPersonalOrg();
    const now = Date.now();
    const subId = `app_sub_${crypto.randomUUID()}`;
    await runRevenueCatWebhookWorkflow(db, {
      app_user_id: user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subId,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    });

    const expirationResponse = await app.request(
      "/billing/revenuecat/webhook",
      {
        method: "POST",
        headers: {
          Authorization: TEST_AUTH,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          api_version: "1.0",
          event: {
            app_user_id: user.userId,
            entitlement_ids: null,
            event_timestamp_ms: now + 1000,
            id: crypto.randomUUID(),
            original_transaction_id: subId,
            product_id: "sync_solo_monthly",
            store: "APP_STORE",
            subscriber_attributes: null,
            type: "EXPIRATION",
          },
        }),
      },
    );
    expect(expirationResponse.status).toBe(200);
    expect(await expirationResponse.json()).toEqual({
      outcome: "applied",
      received: true,
    });

    const blankIdResponse = await app.request("/billing/revenuecat/webhook", {
      method: "POST",
      headers: {
        Authorization: TEST_AUTH,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        api_version: "1.0",
        event: {
          app_user_id: user.userId,
          event_timestamp_ms: now + 2000,
          id: "   ",
          type: "TEST",
        },
      }),
    });
    expect(blankIdResponse.status).toBe(400);

    // TRANSFER events use loosePlainObject; extra app_user_id: null or "" must not 500/400.
    for (const extraAppUserId of [null, ""]) {
      const transferId = `transfer_extra_${crypto.randomUUID()}`;
      await db.insert(revenuecatWebhookEvents).values({
        appUserId: user.userId,
        eventId: transferId,
        eventTimestamp: new Date(now + 3000),
        eventType: "TRANSFER",
        organizationId,
        outcome: "applied",
        store: "PLAY_STORE",
      });
      const transferResponse = await app.request(
        "/billing/revenuecat/webhook",
        {
          method: "POST",
          headers: {
            Authorization: TEST_AUTH,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            api_version: "1.0",
            event: {
              app_user_id: extraAppUserId,
              event_timestamp_ms: now + 3000,
              id: transferId,
              store: "PLAY_STORE",
              transferred_from: [crypto.randomUUID()],
              transferred_to: [user.userId],
              type: "TRANSFER",
            },
          }),
        },
      );
      expect(transferResponse.status).toBe(200);
      expect(await transferResponse.json()).toEqual({
        outcome: "duplicate",
        received: true,
      });
    }
  } finally {
    if (previousAuth === undefined) {
      delete process.env[WEBHOOK_AUTH_ENV];
    } else {
      process.env[WEBHOOK_AUTH_ENV] = previousAuth;
    }
  }
});

test("already-claimed TRANSFER redelivery short-circuits before calling RevenueCat", async () => {
  const { organizationId, user } = await registerPersonalOrg();
  const eventId = `transfer_dup_${crypto.randomUUID()}`;
  await db.insert(revenuecatWebhookEvents).values({
    appUserId: user.userId,
    eventId,
    eventTimestamp: new Date(),
    eventType: "TRANSFER",
    organizationId,
    outcome: "applied",
    store: "PLAY_STORE",
  });
  const outcome = await processRevenueCatWebhook(
    getDefaultApiServiceRuntime(),
    {
      environment: "PRODUCTION",
      event_timestamp_ms: Date.now(),
      id: eventId,
      store: "PLAY_STORE",
      transferred_from: [crypto.randomUUID()],
      transferred_to: [user.userId],
      type: "TRANSFER",
    },
    {
      env: {
        REVENUECAT_PROJECT_ID: "proj_1",
        REVENUECAT_V2_SECRET_KEY: "sk_test",
      },
      fetchImpl: workersFetch(async () => {
        throw new Error("Duplicate transfer must not reach RevenueCat");
      }),
    },
  );
  expect(outcome).toEqual({ status: "duplicate" });
});
