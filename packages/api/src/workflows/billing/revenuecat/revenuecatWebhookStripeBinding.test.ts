import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { registerBillingOrg } from "../../../../test/helpers/billing/billingRouteFixtures";
import {
  createActiveBillingRow,
  expectWebhookEventUnclaimed,
  readBillingStatusValue,
  replaceStripeSeatBinding,
  seedStripeBillingAndSeats,
} from "../../../../test/helpers/billing/billingWorkflowFixtures";
import { readWebhookEventOutcome } from "../../../../test/helpers/billing/revenuecatTransferFixtures";
import {
  addSyntheticEffectiveOrganizationMembers,
  revenuecatPurchaseEvent,
  THIRTY_DAYS_MS,
  withMutedConsoleError,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import {
  expectRevenueCatErrorAlert,
  readOrganizationBillingColumns,
  seedMinimalStripeSeatRow,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { readStripeSeatRow } from "../../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import { loadOrganizationBillingSeatUsage } from "../organizationSeatUsage";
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

function stripeWebhookEvent(input: {
  readonly appUserId?: string;
  readonly eventId?: string;
  readonly expirationAtMs?: number;
  readonly metadata?: Record<string, string>;
  readonly orgIdAttribute?: string;
  readonly originalTransactionId: string;
  readonly productId?: string;
  readonly type: "EXPIRATION" | "INITIAL_PURCHASE" | "RENEWAL";
}) {
  return {
    app_user_id: input.appUserId ?? crypto.randomUUID(),
    ...(input.type === "EXPIRATION" ? {} : { entitlement_ids: ["sync"] }),
    event_timestamp_ms: Date.now(),
    ...(input.expirationAtMs !== undefined
      ? { expiration_at_ms: input.expirationAtMs }
      : {}),
    id: input.eventId ?? crypto.randomUUID(),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    original_transaction_id: input.originalTransactionId,
    ...(input.productId ? { product_id: input.productId } : {}),
    store: "STRIPE",
    ...(input.orgIdAttribute
      ? { subscriber_attributes: { orgId: { value: input.orgIdAttribute } } }
      : {}),
    type: input.type,
  };
}

test("a Stripe si_ event uses its durable binding, not mutable orgId", async () => {
  const boundOrganizationId = await createActiveBillingRow();
  const mutableOrganizationId = await createActiveBillingRow();
  await seedMinimalStripeSeatRow(boundOrganizationId, {
    subscriptionId: "sub_bound",
    subscriptionItemId: "si_bound",
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    stripeWebhookEvent({
      orgIdAttribute: mutableOrganizationId,
      originalTransactionId: "si_bound",
      type: "EXPIRATION",
    }),
  );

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
  await seedMinimalStripeSeatRow(organizationId, {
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
    stripeWebhookEvent({
      appUserId,
      eventId,
      originalTransactionId: "sub_old_provider",
      type: "EXPIRATION",
    }),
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

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    stripeWebhookEvent({
      eventId,
      metadata: { orgId: "not-a-uuid" },
      orgIdAttribute: mutableOrganizationId,
      originalTransactionId: "si_unresolved",
      type: "EXPIRATION",
    }),
  );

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
  await seedMinimalStripeSeatRow(boundOrganizationId, {
    subscriptionId: "sub_metadata_mismatch",
    subscriptionItemId: "si_metadata_mismatch",
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    stripeWebhookEvent({
      metadata: { orgId: metadataOrganizationId },
      orgIdAttribute: boundOrganizationId,
      originalTransactionId: "si_metadata_mismatch",
      type: "EXPIRATION",
    }),
  );

  expect(outcome).toEqual({
    billingStatus: "disabled",
    organizationId: boundOrganizationId,
    status: "applied",
  });
  expect(await readBillingStatusValue(boundOrganizationId)).toBe("disabled");
  expect(await readBillingStatusValue(metadataOrganizationId)).toBe("active");
});

test("a promotional grant preserves a live Stripe seat binding", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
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
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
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

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    stripeWebhookEvent({
      appUserId,
      eventId,
      metadata: { orgId: metadataOrganizationId },
      orgIdAttribute: mutableOrganizationId,
      originalTransactionId: "si_no_longer_resolved",
      type: "EXPIRATION",
    }),
  );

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
  const { organizationId, user: admin } = await registerBillingOrg();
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
    stripeWebhookEvent({
      appUserId: admin.userId,
      expirationAtMs,
      originalTransactionId: "sub_outgrown",
      productId: "prod_sync",
      type: "RENEWAL",
    }),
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
  expect(
    (
      await readOrganizationBillingColumns(organizationId)
    )?.currentPeriodEndsAt?.getTime(),
  ).toBe(expirationAtMs);
});

test("a new unknown Stripe price retries with an operator alert", async () => {
  const organizationId = await createActiveBillingRow();
  const eventId = crypto.randomUUID();
  await seedMinimalStripeSeatRow(organizationId, {
    priceId: "price_unknown",
    subscriptionId: "sub_unknown_price",
    subscriptionItemId: "si_unknown_price",
  });

  await expectRevenueCatErrorAlert(
    stripeWebhookEvent({
      eventId,
      expirationAtMs: Date.now() + THIRTY_DAYS_MS,
      originalTransactionId: "sub_unknown_price",
      productId: "prod_sync",
      type: "RENEWAL",
    }),
    {
      reason: "Stripe subscription tier could not be resolved",
      status: "retry",
    },
    `RevenueCat paid grant ${eventId} was not applied: Stripe subscription tier could not be resolved`,
  );
  await expectWebhookEventUnclaimed(eventId);
});

test("an oversized Stripe grant renews while bounding assignments", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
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
      stripeWebhookEvent({
        appUserId: admin.userId,
        eventId,
        expirationAtMs: Date.now() + THIRTY_DAYS_MS,
        originalTransactionId: "sub_oversized",
        productId: "prod_sync",
        type: "INITIAL_PURCHASE",
      }),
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
  expect(await readWebhookEventOutcome(eventId)).toBeDefined();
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
