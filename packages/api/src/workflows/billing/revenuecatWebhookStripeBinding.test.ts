import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  createActiveBillingRow,
  expectWebhookEventUnclaimed,
  readBillingStatusValue,
  replaceStripeSeatBinding,
  seedStripeBillingAndSeats,
} from "../../../test/helpers/billingWorkflowFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import {
  addSyntheticEffectiveOrganizationMembers,
  revenuecatPurchaseEvent,
  THIRTY_DAYS_MS,
  withMutedConsoleError,
} from "../../../test/helpers/revenuecatWebhook";
import { loadOrganizationBillingSeatUsage } from "./organizationSeatUsage";
import {
  type RevenueCatWebhookOutcome,
  runRevenueCatWebhookWorkflow,
} from "./revenuecatWebhook";

async function expectLockedRetry(
  outcome: RevenueCatWebhookOutcome,
  eventId: string,
): Promise<void> {
  expect(outcome).toEqual({
    reason: "Stripe binding changed before RevenueCat event application",
    status: "retry",
  });
  await expectWebhookEventUnclaimed(eventId);
}

test("a Stripe si_ event uses its durable binding, not mutable orgId", async () => {
  const boundOrganizationId = await createActiveBillingRow();
  const mutableOrganizationId = await createActiveBillingRow();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId: boundOrganizationId,
    subscriptionId: "sub_bound",
    subscriptionItemId: "si_bound",
  });

  const outcome = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: crypto.randomUUID(),
    event_timestamp_ms: Date.now(),
    id: crypto.randomUUID(),
    original_transaction_id: "si_bound",
    store: "STRIPE",
    subscriber_attributes: {
      orgId: { value: mutableOrganizationId },
    },
    type: "EXPIRATION",
  });

  expect(outcome).toEqual({
    billingStatus: "disabled",
    organizationId: boundOrganizationId,
    status: "applied",
  });
  expect(await readBillingStatusValue(boundOrganizationId)).toBe("disabled");
  expect(await readBillingStatusValue(mutableOrganizationId)).toBe("active");
});

test("exact provider lookup cannot override a newer outbox subscription", async () => {
  const appUserId = crypto.randomUUID();
  const organizationId = await createActiveBillingRow({
    providerCustomerId: appUserId,
    providerSubscriptionId: "sub_new_provider",
  });
  const eventId = crypto.randomUUID();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    subscriptionId: "sub_new_provider",
    subscriptionItemId: "si_new_provider",
  });
  const fetchImpl = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(
      JSON.stringify({
        id: "sub_old_provider",
        items: {
          data: [
            {
              id: "si_old_provider",
              price: { id: "price_sync" },
              quantity: 1,
            },
          ],
        },
        metadata: { orgId: organizationId },
      }),
    )) as typeof fetch;

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: appUserId,
      event_timestamp_ms: Date.now(),
      id: eventId,
      original_transaction_id: "sub_old_provider",
      store: "STRIPE",
      type: "EXPIRATION",
    },
    new Date(),
    {
      stripe: {
        env: {
          STRIPE_SECRET_KEY: "sk_test",
          STRIPE_SYNC_SOLO_PRICE_ID: "price_sync",
        },
        fetchImpl,
      },
    },
  );

  await expectLockedRetry(outcome, eventId);
  expect(await readBillingStatusValue(organizationId)).toBe("active");
});

test("unsafe Stripe si_ metadata never falls back to mutable orgId", async () => {
  const mutableOrganizationId = await createActiveBillingRow();
  const eventId = crypto.randomUUID();

  const outcome = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: crypto.randomUUID(),
    event_timestamp_ms: Date.now(),
    id: eventId,
    metadata: { orgId: "not-a-uuid" },
    original_transaction_id: "si_unresolved",
    store: "STRIPE",
    subscriber_attributes: {
      orgId: { value: mutableOrganizationId },
    },
    type: "EXPIRATION",
  });

  expect(outcome).toEqual({
    reason: "Stripe subscription lookup failed for a Stripe-store event",
    status: "retry",
  });
  expect(await readBillingStatusValue(mutableOrganizationId)).toBe("active");
  await expectWebhookEventUnclaimed(eventId);
});

test("an exact durable binding is authoritative over stale metadata", async () => {
  const boundOrganizationId = await createActiveBillingRow();
  const metadataOrganizationId = await createActiveBillingRow();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId: boundOrganizationId,
    subscriptionId: "sub_metadata_mismatch",
    subscriptionItemId: "si_metadata_mismatch",
  });

  const outcome = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: crypto.randomUUID(),
    event_timestamp_ms: Date.now(),
    id: crypto.randomUUID(),
    metadata: { orgId: metadataOrganizationId },
    original_transaction_id: "si_metadata_mismatch",
    store: "STRIPE",
    subscriber_attributes: {
      orgId: { value: boundOrganizationId },
    },
    type: "EXPIRATION",
  });

  expect(outcome).toEqual({
    billingStatus: "disabled",
    organizationId: boundOrganizationId,
    status: "applied",
  });
  expect(await readBillingStatusValue(boundOrganizationId)).toBe("disabled");
  expect(await readBillingStatusValue(metadataOrganizationId)).toBe("active");
});

test("a promotional grant preserves a live Stripe seat binding", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const eventNow = new Date("2099-01-01T00:00:00.000Z");
  await replaceStripeSeatBinding(organizationId, {
    nextAttemptAt: eventNow,
    priceId: "price_team_5",
    subscriptionId: "sub_still_live",
    subscriptionItemId: "si_still_live",
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    revenuecatPurchaseEvent(
      { appUserId: admin.userId, at: eventNow.getTime(), organizationId },
      {
        entitlement_ids: ["sync"],
        product_id: "sync_team_5_monthly",
        purchased_at_ms: undefined,
        store: "PROMOTIONAL",
      },
    ),
    eventNow,
  );

  expect(outcome).toMatchObject({ organizationId, status: "applied" });
  const [binding] = await db
    .select({
      subscriptionId: organizationBillingStripeSeats.subscriptionId,
      subscriptionItemId: organizationBillingStripeSeats.subscriptionItemId,
    })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(binding).toEqual({
    subscriptionId: "sub_still_live",
    subscriptionItemId: "si_still_live",
  });
});

test("an si_-only event with metadata no longer binds an organization", async () => {
  const appUserId = crypto.randomUUID();
  const metadataOrganizationId = await createActiveBillingRow({
    providerCustomerId: appUserId,
    providerSubscriptionId: "si_no_longer_resolved",
  });
  const mutableOrganizationId = await createActiveBillingRow();
  const eventId = crypto.randomUUID();

  const outcome = await runRevenueCatWebhookWorkflow(db, {
    app_user_id: appUserId,
    event_timestamp_ms: Date.now(),
    id: eventId,
    metadata: { orgId: metadataOrganizationId },
    original_transaction_id: "si_no_longer_resolved",
    store: "STRIPE",
    subscriber_attributes: {
      orgId: { value: mutableOrganizationId },
    },
    type: "EXPIRATION",
  });

  // Post-greenfield there is no metadata-only Stripe resolution: an event
  // whose only identifier is an si_ item must attribute through Stripe
  // itself, so this one stays an unclaimed retry (503) — never a silently
  // suppressed ignore — and mutates no billing row.
  expect(outcome).toEqual({
    reason: "Stripe subscription lookup failed for a Stripe-store event",
    status: "retry",
  });
  await expectWebhookEventUnclaimed(eventId);
  expect(await readBillingStatusValue(metadataOrganizationId)).toBe("active");
  expect(await readBillingStatusValue(mutableOrganizationId)).toBe("active");
});

test("a Stripe renewal applies while its asynchronous tier update lags the roster", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 5,
    organizationId,
  });
  await seedStripeBillingAndSeats({
    billing: {
      providerCustomerId: admin.userId,
      providerProductId: "price_team_5",
      providerSubscriptionId: "sub_outgrown",
      seatCount: 5,
      status: "active",
    },
    organizationId,
    seats: {
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
      priceId: "price_team_5",
      subscriptionId: "sub_outgrown",
      subscriptionItemId: "si_outgrown",
    },
  });
  const expirationAtMs = Date.now() + THIRTY_DAYS_MS;

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: admin.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: Date.now(),
      expiration_at_ms: expirationAtMs,
      id: crypto.randomUUID(),
      original_transaction_id: "sub_outgrown",
      product_id: "prod_sync",
      store: "STRIPE",
      type: "RENEWAL",
    },
    new Date(),
    {
      stripe: {
        env: {
          STRIPE_SECRET_KEY: "sk_test",
          STRIPE_SYNC_TEAM_5_PRICE_ID: "price_team_5",
        },
      },
    },
  );

  expect(outcome).toMatchObject({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  const [billing] = await db
    .select({ currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(billing?.currentPeriodEndsAt?.getTime()).toBe(expirationAtMs);
});

test("a new unknown Stripe price retries with an operator alert", async () => {
  const organizationId = await createActiveBillingRow();
  const eventId = crypto.randomUUID();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: "price_unknown",
    subscriptionId: "sub_unknown_price",
    subscriptionItemId: "si_unknown_price",
  });

  await withMutedConsoleError(async (errorSpy) => {
    const outcome = await runRevenueCatWebhookWorkflow(db, {
      app_user_id: crypto.randomUUID(),
      entitlement_ids: ["sync"],
      event_timestamp_ms: Date.now(),
      expiration_at_ms: Date.now() + THIRTY_DAYS_MS,
      id: eventId,
      original_transaction_id: "sub_unknown_price",
      product_id: "prod_sync",
      store: "STRIPE",
      type: "RENEWAL",
    });

    expect(outcome).toEqual({
      reason: "Stripe subscription tier could not be resolved",
      status: "retry",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      `RevenueCat paid grant ${eventId} was not applied: Stripe subscription tier could not be resolved`,
    );
  });
  await expectWebhookEventUnclaimed(eventId);
});

test("an oversized Stripe grant renews while bounding assignments", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 10,
    organizationId,
  });
  await seedStripeBillingAndSeats({
    billing: {
      providerCustomerId: admin.userId,
      providerProductId: "price_team_10",
      providerSubscriptionId: "sub_oversized",
      seatCount: 10,
      status: "trialing",
    },
    organizationId,
    seats: {
      priceId: "price_team_10",
      subscriptionId: "sub_oversized",
      subscriptionItemId: "si_oversized",
    },
  });
  const eventId = crypto.randomUUID();

  await withMutedConsoleError(async (errorSpy) => {
    const outcome = await runRevenueCatWebhookWorkflow(
      db,
      {
        app_user_id: admin.userId,
        entitlement_ids: ["sync"],
        event_timestamp_ms: Date.now(),
        expiration_at_ms: Date.now() + THIRTY_DAYS_MS,
        id: eventId,
        original_transaction_id: "sub_oversized",
        product_id: "prod_sync",
        store: "STRIPE",
        type: "INITIAL_PURCHASE",
      },
      new Date(),
      {
        stripe: {
          env: {
            STRIPE_SECRET_KEY: "sk_test",
            STRIPE_SYNC_TEAM_10_PRICE_ID: "price_team_10",
          },
        },
      },
    );

    expect(outcome).toEqual({
      billingStatus: "active",
      organizationId,
      status: "applied",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
  const [claimed] = await db
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  expect(claimed).toBeDefined();
  expect(await readBillingStatusValue(organizationId)).toBe("active");
  expect(
    await loadOrganizationBillingSeatUsage({
      executor: db,
      organizationId,
      sessionUserId: admin.userId,
    }),
  ).toMatchObject({
    assignedSeatCount: 10,
    currentUserHasSyncSeat: true,
  });
});
