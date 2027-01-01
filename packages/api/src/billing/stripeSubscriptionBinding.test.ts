import { expect, spyOn, test } from "bun:test";
import { workersFetch } from "../../test/helpers/workersFetch";
import { getSubscriptionBinding } from "./stripeSubscriptionBinding";

const SOLO_PRICE_ENV = { STRIPE_SYNC_SOLO_PRICE_ID: "price_sync" };

async function loadBinding(
  subscriptionId: string,
  payload: unknown,
  priceEnv: Readonly<Record<string, string>> = SOLO_PRICE_ENV,
) {
  const urls: string[] = [];
  const fetchImpl = workersFetch(async (input) => {
    urls.push(String(input));
    return Response.json(payload);
  });
  const binding = await getSubscriptionBinding(subscriptionId, {
    env: { STRIPE_SECRET_KEY: "sk_test_123", ...priceEnv },
    fetchImpl,
  });
  return { binding, urls };
}

test("subscription binding reads the licensed sync item and recovery email", async () => {
  const { binding, urls } = await loadBinding("sub_1", {
    id: "sub_1",
    status: "active",
    customer: { id: "cus_1", email: "customer@example.com" },
    default_payment_method: {
      billing_details: { email: "card@example.com" },
    },
    current_period_start: 1_767_225_600,
    current_period_end: 1_769_904_000,
    metadata: { userId: "user-1", orgId: "org-1" },
    items: {
      data: [
        {
          id: "si_1",
          quantity: 1,
          price: {
            id: "price_sync",
            currency: "usd",
            recurring: { interval: "month", interval_count: 3 },
            unit_amount: 499,
          },
        },
      ],
    },
  });

  expect(binding).toEqual({
    billingPeriodEndsAt: new Date("2026-02-01T00:00:00.000Z"),
    billingPeriodStartsAt: new Date("2026-01-01T00:00:00.000Z"),
    cancelAtPeriodEnd: false,
    currency: "usd",
    customerEmail: "customer@example.com",
    customerId: "cus_1",
    interval: "month",
    intervalCount: 3,
    organizationId: "org-1",
    paymentMethodBillingEmail: "card@example.com",
    pendingInvoiceId: null,
    priceId: "price_sync",
    seatQuantity: 1,
    status: "active",
    subscriptionItemId: "si_1",
    unitAmount: 499,
    userId: "user-1",
  });
  expect(urls).toEqual([
    "https://api.stripe.com/v1/subscriptions/sub_1?expand[]=customer&expand[]=default_payment_method",
  ]);
});

test("subscription binding refuses seat capacity for a non-unit quantity", async () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { binding } = await loadBinding(
      "sub_legacy",
      {
        id: "sub_legacy",
        metadata: { orgId: "org-1" },
        items: {
          data: [
            { id: "si_legacy", quantity: 7, price: { id: "price_team_10" } },
          ],
        },
      },
      { STRIPE_SYNC_TEAM_10_PRICE_ID: "price_team_10" },
    );

    expect(binding?.seatQuantity).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      "Stripe subscription sub_legacy has invalid quantity 7; fixed-tier subscriptions require quantity 1",
    );
  } finally {
    errorSpy.mockRestore();
  }
});

test("subscription binding never guesses a seat item without a configured price", async () => {
  const { binding } = await loadBinding(
    "sub_1",
    {
      id: "sub_1",
      status: "active",
      metadata: { userId: "user-1", orgId: "org-1" },
      items: {
        data: [{ id: "si_other", quantity: 7, price: { id: "price_other" } }],
      },
    },
    {},
  );

  expect(binding).toMatchObject({
    currency: null,
    interval: null,
    intervalCount: null,
    organizationId: "org-1",
    priceId: null,
    seatQuantity: null,
    subscriptionItemId: null,
    unitAmount: null,
  });
});

test("subscription binding alerts when a configured Price was rotated", async () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { binding } = await loadBinding(
      "sub_rotated",
      {
        metadata: { orgId: "org-1" },
        items: {
          data: [{ id: "si_1", price: { id: "price_rotated" }, quantity: 1 }],
        },
      },
      { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo" },
    );
    expect(binding?.seatQuantity).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      "Stripe subscription sub_rotated has no item matching the configured fixed-tier Prices; observed: price_rotated",
    );
  } finally {
    errorSpy.mockRestore();
  }
});

test("subscription binding rejects an ambiguous duplicate seat item", async () => {
  const { binding } = await loadBinding("sub_1", {
    id: "sub_1",
    metadata: { orgId: "org-1" },
    items: {
      data: [
        { id: "si_1", quantity: 1, price: { id: "price_sync" } },
        { id: "si_2", quantity: 1, price: { id: "price_sync" } },
      ],
    },
  });

  expect(binding).toMatchObject({
    currency: null,
    interval: null,
    intervalCount: null,
    priceId: null,
    seatQuantity: null,
    subscriptionItemId: null,
    unitAmount: null,
  });
});

test("subscription binding rejects a negative unit amount", async () => {
  const { binding } = await loadBinding("sub_1", {
    id: "sub_1",
    metadata: { orgId: "org-1" },
    items: {
      data: [
        {
          id: "si_1",
          quantity: 1,
          price: { id: "price_sync", unit_amount: -1 },
        },
      ],
    },
  });

  expect(binding?.unitAmount).toBeNull();
});
