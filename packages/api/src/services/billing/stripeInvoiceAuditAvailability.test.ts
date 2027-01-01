import { expect, test } from "bun:test";
import {
  deliverStripeInvoiceWebhook,
  partialPaidInvoiceEvent,
  readInvoiceEventsByInvoice,
  readInvoiceEventsByOrg,
  seedStripeInvoiceAuditOrg,
  withMutedConsoleWarn,
} from "../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import { paidInvoiceEvent } from "../../../test/helpers/billing/stripeWebhook";

function subscriptionExpandUrl(subscriptionId: string): string {
  return `GET https://api.stripe.com/v1/subscriptions/${subscriptionId}?expand[]=customer&expand[]=default_payment_method`;
}

async function expectSingleSubscriptionIgnoredOutcome(input: {
  readonly event: Record<string, unknown>;
  readonly reason: string;
  readonly subscription: Record<string, unknown>;
  readonly subscriptionId: string;
}): Promise<void> {
  const urls: string[] = [];
  const outcome = await deliverStripeInvoiceWebhook(input.event, {
    stripeResponses: [{ body: input.subscription }],
    stripeUrls: urls,
  });
  expect(outcome).toEqual({ status: "ignored", reason: input.reason });
  expect(urls).toEqual([subscriptionExpandUrl(input.subscriptionId)]);
}

async function recoverableUpdateFixture() {
  const seeded = await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const completeEvent = paidInvoiceEvent({
    amountPaid: 842,
    billingReason: "subscription_update",
    invoiceId: seeded.invoiceId,
    subscription: seeded.subscription,
  });
  const partialEvent = partialPaidInvoiceEvent({
    billingReason: "subscription_update",
    created: 1_783_123_456,
    invoiceId: seeded.invoiceId,
    subscriptionId: seeded.subscriptionId,
  });
  return { ...seeded, completeEvent, partialEvent };
}

test("an incomplete non-seat invoice is acknowledged without provider retries", async () => {
  const { organizationId, subscription, subscriptionId } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const event = partialPaidInvoiceEvent({
    billingReason: "subscription_update",
    created: 1_783_123_456,
    id: `evt_${organizationId}`,
    subscriptionId,
  });
  await withMutedConsoleWarn(async (warningSpy) => {
    await expectSingleSubscriptionIgnoredOutcome({
      event,
      reason: "Paid invoice audit details unavailable",
      subscription,
      subscriptionId,
    });
    expect(warningSpy).toHaveBeenCalledWith(
      "Paid invoice audit details are unavailable",
      {
        invoiceId: null,
        organizationId,
        providerEventId: `evt_${organizationId}`,
      },
    );
  });
  expect(await readInvoiceEventsByOrg(organizationId)).toHaveLength(0);
});

test("a truncated non-seat invoice records its exact total without pagination", async () => {
  const { invoiceId, subscription, subscriptionId } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const event = paidInvoiceEvent({
    amountPaid: 317,
    billingReason: "subscription_update",
    invoiceId,
    subscription,
  });
  event.data.object.lines.has_more = true;

  await expectSingleSubscriptionIgnoredOutcome({
    event,
    reason: "Paid invoice requires no seat-period reconciliation",
    subscription,
    subscriptionId,
  });
  const [row] = await readInvoiceEventsByInvoice(invoiceId);
  expect(row).toMatchObject({
    seatCount: null,
    totalAmount: 317,
    unitAmount: null,
  });
});

test("a recoverable non-seat invoice is completed from the pinned lookup", async () => {
  const fixture = await recoverableUpdateFixture();
  const urls: string[] = [];

  const outcome = await deliverStripeInvoiceWebhook(fixture.partialEvent, {
    stripeResponses: [
      { body: fixture.subscription },
      { body: fixture.completeEvent.data.object },
    ],
    stripeUrls: urls,
  });

  expect(outcome).toEqual({
    status: "ignored",
    reason: "Paid invoice requires no seat-period reconciliation",
  });
  expect(urls).toEqual([
    `GET https://api.stripe.com/v1/subscriptions/${fixture.subscriptionId}?expand[]=customer&expand[]=default_payment_method`,
    `GET https://api.stripe.com/v1/invoices/${fixture.invoiceId}`,
  ]);
  const [row] = await readInvoiceEventsByInvoice(fixture.invoiceId);
  expect(row).toMatchObject({
    providerEventId: `evt_${fixture.invoiceId}_partial`,
    seatCount: 5,
    totalAmount: 842,
    unitAmount: 1_000,
  });
});

test("a missing non-seat invoice is acknowledged after its pinned 404", async () => {
  const fixture = await recoverableUpdateFixture();

  await withMutedConsoleWarn(async (warningSpy) => {
    const outcome = await deliverStripeInvoiceWebhook(fixture.partialEvent, {
      stripeResponses: [
        { body: fixture.subscription },
        { body: {}, status: 404 },
      ],
    });

    expect(outcome).toEqual({
      status: "ignored",
      reason: "Paid invoice audit details unavailable",
    });
    expect(warningSpy).toHaveBeenCalledTimes(1);
  });
  expect(await readInvoiceEventsByOrg(fixture.organizationId)).toHaveLength(0);
});

test("a transient non-seat invoice lookup still asks Stripe to redeliver", async () => {
  const fixture = await recoverableUpdateFixture();

  await expect(
    deliverStripeInvoiceWebhook(fixture.partialEvent, {
      stripeResponses: [
        { body: fixture.subscription },
        { body: {}, status: 500 },
      ],
    }),
  ).rejects.toThrow("Stripe invoice lookup failed with status 500");

  expect(await readInvoiceEventsByOrg(fixture.organizationId)).toHaveLength(0);
});

test("a renewal without an invoice id is terminally acknowledged", async () => {
  const { invoiceId, organizationId, subscription } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const event = paidInvoiceEvent({
    billingReason: "subscription_cycle",
    invoiceId,
    subscription,
  });
  Reflect.deleteProperty(event.data.object, "id");

  const outcome = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: [{ body: subscription }],
  });

  expect(outcome).toEqual({
    status: "ignored",
    reason: "Renewal invoice carries no id",
  });
  expect(await readInvoiceEventsByOrg(organizationId)).toHaveLength(0);
});
