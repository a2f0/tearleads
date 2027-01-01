import { expect, test } from "bun:test";
import {
  STRIPE_PAYLOAD_CHECKOUT as BASE_CHECKOUT,
  STRIPE_PAYLOAD_ENV as ENV,
  STRIPE_PAYLOAD_PRICE as TEAM_5_PRICE,
} from "../../test/helpers/billing/stripePayloadFetch";
import { workersFetch } from "../../test/helpers/workersFetch";
import { createSyncSubscription } from "./stripeApi";
import { createCheckoutSession } from "./stripeCheckoutSession";

function priceFetch(body: unknown, urls: string[]): typeof fetch {
  return workersFetch(async (input) => {
    urls.push(String(input));
    return Response.json(body);
  });
}

test("subscription creation fails closed for a mispriced configured tier", async () => {
  const urls: string[] = [];
  const result = await createSyncSubscription(
    { ...BASE_CHECKOUT, checkoutAttemptId: "attempt-inline-invalid" },
    {
      env: ENV,
      fetchImpl: priceFetch({ ...TEAM_5_PRICE, unit_amount: 999 }, urls),
    },
  );

  expect(result).toBeNull();
  expect(urls).toEqual([
    "https://api.stripe.com/v1/prices/price_sync?expand[]=product",
  ]);
});

test("hosted checkout fails closed for a mispriced configured tier", async () => {
  const urls: string[] = [];
  const result = await createCheckoutSession(
    {
      ...BASE_CHECKOUT,
      checkoutAttemptId: "attempt-hosted-invalid",
      expiresAt: new Date("2030-01-01T00:45:00.000Z"),
      returnUrl: "https://app.example/billing",
    },
    {
      env: ENV,
      fetchImpl: priceFetch({ ...TEAM_5_PRICE, currency: "eur" }, urls),
    },
  );

  expect(result).toBeNull();
  expect(urls).toEqual([
    "https://api.stripe.com/v1/prices/price_sync?expand[]=product",
  ]);
});
