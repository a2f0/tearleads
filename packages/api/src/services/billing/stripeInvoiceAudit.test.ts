import { expect, test } from "bun:test";
import { withMutedConsoleError } from "../../../test/helpers/billing/revenuecatWebhook";
import {
  DEFAULT_INVOICE_PERIOD_END,
  DEFAULT_INVOICE_PERIOD_START,
  deliverStripeInvoiceWebhook,
  partialPaidInvoiceEvent,
  readInvoiceEventsByInvoice,
  seedStripeInvoiceAuditOrg,
} from "../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import {
  paidInvoiceEvent,
  stripeSubscriptionBody,
} from "../../../test/helpers/billing/stripeWebhook";

test("duplicate delivery records one exact financial snapshot", async () => {
  const periodStart = DEFAULT_INVOICE_PERIOD_START;
  const periodEnd = DEFAULT_INVOICE_PERIOD_END;
  const paidAt = 1_783_123_456;
  const totalAmount = 3_000_000_001;
  const {
    invoiceId,
    organizationId,
    subscription: invoiceSubscription,
    subscriptionId,
    subscriptionItemId,
  } = await seedStripeInvoiceAuditOrg({
    periodEnd,
    periodStart,
    price: { id: "price_historical", intervalCount: 1, unitAmount: 1_000 },
    quantity: 3,
  });
  const event = paidInvoiceEvent({
    // Deliberately exceeds INT32 and differs from quantity * unit_amount. The
    // audit must preserve Stripe's exact charged total without recomputing it.
    amountPaid: totalAmount,
    billingReason: "subscription_cycle",
    invoiceId,
    paidAt,
    subscription: invoiceSubscription,
  });
  // The webhook was delayed until after the subscription moved to a new
  // quantity, price, and period. History must retain the invoice's line facts.
  const currentSubscription = stripeSubscriptionBody(
    7,
    periodEnd,
    periodEnd + 2_678_400,
    subscriptionId,
    subscriptionItemId,
    organizationId,
    { unitAmount: 1_500 },
  );
  const responses = [
    { body: currentSubscription },
    { body: currentSubscription },
  ];

  const first = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: responses,
  });
  const second = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: responses,
  });

  expect(first).toEqual({
    status: "reconciled",
    subscriptionId,
    organizationId,
  });
  expect(second).toEqual(first);
  const rows = await readInvoiceEventsByInvoice(invoiceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    organizationId,
    providerEventId: `evt_${invoiceId}`,
    invoiceId,
    subscriptionId,
    billingReason: "subscription_cycle",
    seatCount: 5,
    priceId: "price_historical",
    unitAmount: 1_000,
    currency: "usd",
    interval: "month",
    intervalCount: 1,
    totalAmount,
    periodStartsAt: new Date(periodStart * 1000),
    periodEndsAt: new Date(periodEnd * 1000),
    occurredAt: new Date(paidAt * 1000),
  });
});

test("an incomplete delivery cannot freeze a partial snapshot", async () => {
  const { invoiceId, subscription, subscriptionId } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const incompleteEvent = partialPaidInvoiceEvent({
    billingReason: "subscription_cycle",
    invoiceId,
    subscriptionId,
  });
  const urls: string[] = [];

  const incomplete = await deliverStripeInvoiceWebhook(incompleteEvent, {
    stripeResponses: [
      { body: subscription },
      { body: incompleteEvent.data.object },
    ],
    stripeUrls: urls,
  });

  expect(incomplete).toEqual({
    status: "retry",
    reason: "Paid invoice details are incomplete",
  });
  expect(urls.some((url) => url.includes(`/v1/invoices/${invoiceId}`))).toBe(
    true,
  );
  expect(await readInvoiceEventsByInvoice(invoiceId)).toHaveLength(0);

  const complete = await deliverStripeInvoiceWebhook(
    paidInvoiceEvent({
      amountPaid: 998,
      billingReason: "subscription_cycle",
      invoiceId,
      subscription,
    }),
    { stripeResponses: [{ body: subscription }] },
  );

  expect(complete.status).toBe("reconciled");
  expect(await readInvoiceEventsByInvoice(invoiceId)).toHaveLength(1);
});

test("a partial webhook is completed from the pinned invoice lookup", async () => {
  const paidAt = 1_783_123_456;
  const { invoiceId, subscription, subscriptionId } =
    await seedStripeInvoiceAuditOrg({ quantity: 3 });
  const completeEvent = paidInvoiceEvent({
    amountPaid: 1_201,
    billingReason: "subscription_cycle",
    invoiceId,
    paidAt,
    subscription,
  });

  const outcome = await deliverStripeInvoiceWebhook(
    partialPaidInvoiceEvent({
      billingReason: "subscription_cycle",
      invoiceId,
      subscriptionId,
    }),
    {
      stripeResponses: [
        { body: subscription },
        { body: completeEvent.data.object },
      ],
    },
  );

  expect(outcome.status).toBe("reconciled");
  const [row] = await readInvoiceEventsByInvoice(invoiceId);
  expect(row).toMatchObject({
    providerEventId: `evt_${invoiceId}_partial`,
    seatCount: 5,
    totalAmount: 1_201,
    occurredAt: new Date(paidAt * 1000),
  });
});

test("subscription updates are audited without resetting the seat period", async () => {
  const { invoiceId, subscription } = await seedStripeInvoiceAuditOrg({
    quantity: 4,
  });

  const outcome = await deliverStripeInvoiceWebhook(
    paidInvoiceEvent({
      amountPaid: 615,
      billingReason: "subscription_update",
      invoiceId,
      subscription,
    }),
    { stripeResponses: [{ body: subscription }] },
  );

  expect(outcome).toEqual({
    status: "ignored",
    reason: "Paid invoice requires no seat-period reconciliation",
  });
  const rows = await readInvoiceEventsByInvoice(invoiceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    billingReason: "subscription_update",
    seatCount: 5,
    totalAmount: 615,
  });
});

test("proration-only updates are audited without incomplete retries", async () => {
  const { invoiceId, subscription, subscriptionId } =
    await seedStripeInvoiceAuditOrg({ quantity: 4 });
  const event = {
    id: `evt_${invoiceId}`,
    type: "invoice.paid",
    created: 1_783_123_456,
    data: {
      object: {
        id: invoiceId,
        amount_paid: 317,
        billing_reason: "subscription_update",
        currency: "usd",
        status_transitions: { paid_at: 1_783_123_456 },
        subscription: subscriptionId,
        lines: {
          has_more: false,
          data: [
            {
              id: `il_${invoiceId}`,
              currency: "usd",
              parent: {
                invoice_item_details: {
                  proration: true,
                  subscription: subscriptionId,
                },
              },
            },
          ],
        },
      },
    },
  };

  const outcome = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: [{ body: subscription }],
  });

  expect(outcome).toEqual({
    status: "ignored",
    reason: "Paid invoice requires no seat-period reconciliation",
  });
  const [row] = await readInvoiceEventsByInvoice(invoiceId);
  expect(row).toMatchObject({
    billingReason: "subscription_update",
    totalAmount: 317,
    seatCount: null,
    priceId: null,
    periodStartsAt: null,
    periodEndsAt: null,
  });
});

test("conflicting redelivery leaves the first immutable snapshot", async () => {
  const { invoiceId, organizationId, subscription } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const firstEvent = paidInvoiceEvent({
    amountPaid: 998,
    billingReason: "subscription_update",
    invoiceId,
    subscription,
  });
  const conflictingEvent = paidInvoiceEvent({
    amountPaid: 999,
    billingReason: "subscription_update",
    invoiceId,
    subscription,
  });
  const responses = [{ body: subscription }, { body: subscription }];

  expect(
    await deliverStripeInvoiceWebhook(firstEvent, {
      stripeResponses: responses,
    }),
  ).toEqual({
    status: "ignored",
    reason: "Paid invoice requires no seat-period reconciliation",
  });
  await withMutedConsoleError(async (errorSpy) => {
    expect(
      await deliverStripeInvoiceWebhook(conflictingEvent, {
        stripeResponses: responses,
      }),
    ).toEqual({
      status: "ignored",
      reason: "Conflicting paid invoice snapshot",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      "Conflicting Stripe invoice audit snapshot; preserving the first snapshot",
      {
        invoiceId,
        organizationId,
        providerEventId: `evt_${invoiceId}`,
      },
    );
  });

  const rows = await readInvoiceEventsByInvoice(invoiceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.totalAmount).toBe(998);
});
