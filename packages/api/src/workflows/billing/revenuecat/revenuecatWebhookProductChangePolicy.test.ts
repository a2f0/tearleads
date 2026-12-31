import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import {
  applyInitialRevenueCatPurchase,
  expectRevenueCatApplied,
  laterRevenueCatEvent,
  readOrganizationBilling,
  readPendingSeatCount,
  revenuecatPurchaseEvent,
  THIRTY_DAYS_MS,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { PRODUCT_CHANGE_BOUND_SUBSCRIPTION_MISMATCH_REASON } from "./revenuecatGrantCapacity";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";
import { TERMINAL_ORGANIZATION_BILLING_REASON } from "./revenuecatWebhookPolicy";

async function createScheduledDowngrade(
  fields: Partial<RevenueCatWebhookEvent> = {},
) {
  const scheduled = await applyInitialRevenueCatPurchase({
    original_transaction_id: `scheduled_change_${crypto.randomUUID()}`,
    product_id: "sync_team_10_monthly",
    store: "PLAY_STORE",
    ...fields,
  });
  await expectRevenueCatApplied(
    laterRevenueCatEvent(scheduled.initial, scheduled.now + 1, {
      new_product_id: "sync_solo_monthly",
      type: "PRODUCT_CHANGE",
    }),
    scheduled.organizationId,
  );
  return scheduled;
}

test("a product change from a different buyer creates no pending state", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const otherBuyer = createTestUser();
  await registerAndAuthenticateWithOrganization(otherBuyer);
  const now = Date.now();
  const initial = revenuecatPurchaseEvent(
    { appUserId: admin.userId, at: now, organizationId },
    {
      original_transaction_id: "buyer_policy_subscription",
      product_id: "sync_solo_monthly",
      store: "PLAY_STORE",
    },
  );
  await expectRevenueCatApplied(initial, organizationId);

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      laterRevenueCatEvent(initial, now + 1, {
        app_user_id: otherBuyer.userId,
        new_product_id: "sync_team_5_monthly",
        type: "PRODUCT_CHANGE",
      }),
    ),
  ).toEqual({
    reason: PRODUCT_CHANGE_BOUND_SUBSCRIPTION_MISMATCH_REASON,
    status: "ignored",
  });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a delayed store grant cannot reactivate a purged organization", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await db
    .update(organizationBilling)
    .set({ purgedAt: new Date(), status: "purged" })
    .where(eq(organizationBilling.organizationId, organizationId));
  const event = revenuecatPurchaseEvent(
    { appUserId: admin.userId, at: Date.now(), organizationId },
    {
      original_transaction_id: `late_${crypto.randomUUID()}`,
      product_id: "sync_solo_monthly",
      store: "PLAY_STORE",
    },
  );

  expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
    reason: TERMINAL_ORGANIZATION_BILLING_REASON,
    status: "ignored",
  });
  expect((await readOrganizationBilling(organizationId)).status).toBe("purged");
});

test("a scheduled change expires when a new paid period keeps the old tier", async () => {
  const { admin, initial, now, organizationId } =
    await createScheduledDowngrade();
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + THIRTY_DAYS_MS, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      purchased_at_ms: now + THIRTY_DAYS_MS,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a native transfer resolves an older scheduled change", async () => {
  const { admin, now, organizationId } = await createScheduledDowngrade();
  await db.insert(revenuecatWebhookEvents).values({
    appUserId: admin.userId,
    eventId: crypto.randomUUID(),
    eventTimestamp: new Date(now + 2),
    eventType: "TRANSFER",
    organizationId,
    originalTransactionId: "replacement_subscription",
    outcome: "applied",
    productId: "sync_team_5_monthly",
    transactionId: "replacement_subscription",
  });

  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a second product change back to the current tier clears the schedule", async () => {
  const { admin, initial, now, organizationId } =
    await createScheduledDowngrade();
  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, {
      new_product_id: "sync_team_10_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );

  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});

test("a renewal resolves a schedule with no known period start", async () => {
  const { admin, initial, now, organizationId } =
    await createScheduledDowngrade({ purchased_at_ms: null });
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBe(1);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, now + 2, {
      expiration_at_ms: now + 2 * THIRTY_DAYS_MS,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readPendingSeatCount(organizationId, admin.userId)).toBeNull();
});
