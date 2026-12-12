import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import {
  applyInitialRevenueCatPurchase,
  expectUnclaimedRetry,
  laterRevenueCatEvent,
  readOrganizationBilling,
  withMutedConsoleError,
} from "../../../test/helpers/revenuecatWebhook";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

const NATIVE_BINDING_CONFLICT_REASON =
  "Native event conflicts with an existing native subscription";
const MISSING_SUBSCRIPTION_REASON =
  "Native purchase is missing a subscription identifier";

test.each(["INITIAL_PURCHASE", "NON_RENEWING_PURCHASE"] as const)(
  "a tokenless native %s cannot create an incomplete binding",
  async (type) => {
    const admin = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(admin);
    const event: RevenueCatWebhookEvent = {
      app_user_id: admin.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: Date.now(),
      expiration_at_ms: Date.now() + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      product_id: "sync_solo_monthly",
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type,
    };

    await expectUnclaimedRetry(event, MISSING_SUBSCRIPTION_REASON);
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerSubscriptionId: null,
      status: "trialing",
    });
  },
);

test.each([
  ["wrong-token", "EXPIRATION"],
  ["tokenless", "EXPIRATION"],
  ["wrong-token", "SUBSCRIPTION_PAUSED"],
  ["tokenless", "SUBSCRIPTION_PAUSED"],
] as const)(
  "a %s native %s cannot revoke the live subscription",
  async (identity, type) => {
    const subscriptionId = `live_${crypto.randomUUID()}`;
    const { initial, now, organizationId } =
      await applyInitialRevenueCatPurchase({
        entitlement_ids: ["sync"],
        original_transaction_id: subscriptionId,
        product_id: "sync_solo_monthly",
        store: "APP_STORE",
      });
    const revoke = laterRevenueCatEvent(initial, now + 1, {
      original_transaction_id:
        identity === "wrong-token" ? `wrong_${crypto.randomUUID()}` : undefined,
      type,
    });

    await expectUnclaimedRetry(revoke, NATIVE_BINDING_CONFLICT_REASON);
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerSubscriptionId: subscriptionId,
      status: "active",
    });
  },
);

test.each(["RENEWAL", "EXPIRATION"] as const)(
  "an exact-token %s cannot bypass missing audit store lineage",
  async (type) => {
    const admin = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(admin);
    const now = Date.now();
    const subscriptionId = `legacy_${crypto.randomUUID()}`;
    await db
      .update(organizationBilling)
      .set({
        provider: "revenuecat",
        providerCustomerId: admin.userId,
        providerProductId: "sync_solo_monthly",
        providerSubscriptionId: subscriptionId,
        status: "active",
      })
      .where(eq(organizationBilling.organizationId, organizationId));

    const event: RevenueCatWebhookEvent = {
      app_user_id: admin.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: now,
      expiration_at_ms: now + 30 * 24 * 60 * 60 * 1_000,
      id: crypto.randomUUID(),
      original_transaction_id: subscriptionId,
      product_id: "sync_solo_monthly",
      purchased_at_ms: now,
      store: "APP_STORE",
      subscriber_attributes: { orgId: { value: organizationId } },
      type,
    };

    await withMutedConsoleError(async () => {
      expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
        reason: NATIVE_BINDING_CONFLICT_REASON,
        status: "retry",
      });
    });
    expect((await readOrganizationBilling(organizationId)).status).toBe(
      "active",
    );
  },
);
