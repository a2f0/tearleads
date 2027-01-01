import { expect, test } from "bun:test";
import {
  DEFAULT_INVOICE_PERIOD_END,
  DEFAULT_INVOICE_PERIOD_START,
  deliverStripeInvoiceWebhook,
  readInvoiceEventsByInvoice,
  readInvoiceEventsByOrg,
  readStripeSeatRow,
  seedStripeInvoiceAuditOrg,
  withMutedConsoleWarn,
} from "../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import {
  paidInvoiceEvent,
  stripeSubscriptionBody,
} from "../../../test/helpers/billing/stripeWebhook";

async function seedCycleInvoiceFixture() {
  const seeded = await seedStripeInvoiceAuditOrg({ quantity: 3 });
  const event = paidInvoiceEvent({
    amountPaid: 1_201,
    billingReason: "subscription_cycle",
    invoiceId: seeded.invoiceId,
    subscription: seeded.subscription,
  });
  return { ...seeded, event };
}

test("an ambiguous cycle records its total and still reconciles paid seats", async () => {
  const { event, invoiceId, organizationId, subscription, subscriptionId } =
    await seedCycleInvoiceFixture();
  const [seatLine] = event.data.object.lines.data;
  if (!seatLine) {
    throw new Error("expected invoice seat line");
  }
  event.data.object.lines.data = [
    {
      ...seatLine,
      price: { ...seatLine.price, id: "price_other_1" },
      subscription_item: "si_other_1",
    },
    {
      ...seatLine,
      price: { ...seatLine.price, id: "price_other_2" },
      subscription_item: "si_other_2",
    },
  ];

  const outcome = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: [{ body: subscription }],
  });

  expect(outcome).toEqual({
    status: "reconciled",
    subscriptionId,
    organizationId,
  });
  const [invoiceRow] = await readInvoiceEventsByInvoice(invoiceId);
  expect(invoiceRow).toMatchObject({
    totalAmount: 1_201,
    seatCount: null,
    priceId: null,
    unitAmount: null,
    periodStartsAt: null,
    periodEndsAt: null,
  });
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    lastInvoiceId: invoiceId,
  });
});

test("an unresolvable cycle line list falls back to its exact total", async () => {
  const { event, invoiceId, organizationId, subscription, subscriptionId } =
    await seedCycleInvoiceFixture();
  event.data.object.lines.has_more = true;
  const repeatedPage = {
    data: [{ id: `il_${organizationId}_repeat` }],
    has_more: true,
  };
  const urls: string[] = [];

  const outcome = await deliverStripeInvoiceWebhook(event, {
    stripeResponses: [
      { body: subscription },
      { body: event.data.object },
      { body: repeatedPage },
      { body: repeatedPage },
    ],
    stripeUrls: urls,
  });

  expect(outcome).toEqual({
    status: "reconciled",
    subscriptionId,
    organizationId,
  });
  expect(urls).toHaveLength(4);
  const [invoiceRow] = await readInvoiceEventsByInvoice(invoiceId);
  expect(invoiceRow).toMatchObject({
    seatCount: null,
    totalAmount: 1_201,
    unitAmount: null,
  });
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    lastInvoiceId: invoiceId,
  });
});

test("an initial purchase without an invoice id still fulfills", async () => {
  const {
    invoiceId,
    organizationId,
    subscription,
    subscriptionId,
    subscriptionItemId,
  } = await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const event = paidInvoiceEvent({ invoiceId, subscription });
  Reflect.deleteProperty(event.data.object, "id");

  const outcome = await deliverStripeInvoiceWebhook(event, {
    revenueCatResponses: [{ body: {} }, { body: {} }, { body: {} }],
    stripeResponses: [{ body: subscription }],
  });

  expect(outcome).toEqual({
    status: "associated",
    subscriptionId,
    organizationId,
  });
  expect(await readInvoiceEventsByOrg(organizationId)).toHaveLength(0);
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    subscriptionItemId,
  });
});

test("a mismatched purchase fails closed before unresolved line pagination", async () => {
  const { invoiceId, organizationId, subscription } =
    await seedStripeInvoiceAuditOrg({ quantity: 2 });
  const event = paidInvoiceEvent({ invoiceId, subscription });
  event.data.object.lines.has_more = true;
  const mismatchedInvoice = {
    ...event.data.object,
    lines: { ...event.data.object.lines, has_more: true },
    subscription: `sub_${organizationId}_other`,
  };
  const revenueCatUrls: string[] = [];
  const stripeUrls: string[] = [];

  const outcome = await deliverStripeInvoiceWebhook(event, {
    revenueCatResponses: [],
    revenueCatUrls,
    stripeResponses: [{ body: subscription }, { body: mismatchedInvoice }],
    stripeUrls,
  });

  expect(outcome).toEqual({
    status: "retry",
    reason: "Paid invoice details are incomplete",
  });
  expect(stripeUrls).toHaveLength(2);
  expect(revenueCatUrls).toHaveLength(0);
  expect(await readInvoiceEventsByOrg(organizationId)).toHaveLength(0);
  expect(await readStripeSeatRow(organizationId)).toBeUndefined();
});

test("a compatible audit redelivery completes association after a partial failure", async () => {
  const organizationId = crypto.randomUUID();
  const firstItemId = `si_${organizationId}_first`;
  const matchedItemId = `si_${organizationId}_matched`;
  const {
    invoiceId,
    subscription: firstSubscription,
    subscriptionId,
  } = await seedStripeInvoiceAuditOrg({
    organizationId,
    quantity: 3,
    subscriptionItemId: firstItemId,
  });
  const matchedSubscription = stripeSubscriptionBody(
    3,
    DEFAULT_INVOICE_PERIOD_START,
    DEFAULT_INVOICE_PERIOD_END,
    subscriptionId,
    matchedItemId,
    organizationId,
  );
  const event = paidInvoiceEvent({
    amountPaid: 1_497,
    billingReason: "subscription_create",
    invoiceId,
    subscription: firstSubscription,
  });
  const [templateLine] = event.data.object.lines.data;
  if (!templateLine) {
    throw new Error("expected invoice line");
  }
  event.data.object.lines.data = [
    { ...templateLine, subscription_item: matchedItemId },
    { ...templateLine, subscription_item: `si_${organizationId}_other` },
  ];

  await expect(
    deliverStripeInvoiceWebhook(event, {
      revenueCatResponses: [{ body: {}, status: 500 }],
      stripeResponses: [
        { body: firstSubscription },
        { body: event.data.object },
      ],
    }),
  ).rejects.toThrow("RevenueCat customer create failed with status 500");

  await withMutedConsoleWarn(async (warningSpy) => {
    const outcome = await deliverStripeInvoiceWebhook(event, {
      revenueCatResponses: [{ body: {} }, { body: {} }, { body: {} }],
      stripeResponses: [{ body: matchedSubscription }],
    });

    expect(outcome).toEqual({
      status: "associated",
      subscriptionId,
      organizationId,
    });
    expect(warningSpy).toHaveBeenCalledWith(
      "Compatible Stripe invoice audit redelivery differs; preserving the first snapshot and continuing fulfillment",
      {
        invoiceId,
        organizationId,
        providerEventId: `evt_${invoiceId}`,
      },
    );
  });

  const [invoiceRow] = await readInvoiceEventsByInvoice(invoiceId);
  expect(invoiceRow).toMatchObject({
    seatCount: null,
    totalAmount: 1_497,
    unitAmount: null,
  });
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    subscriptionItemId: matchedItemId,
  });
});
