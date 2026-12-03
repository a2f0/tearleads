import { expect, test } from "bun:test";
import {
  isStripeCheckoutSessionRequest,
  StripeCheckoutSessionRequestSchema,
} from "./stripeCheckout";

test("Stripe checkout-session requests preserve extensions and input identity", () => {
  const input = {
    priceId: "price_1",
    returnUrl: "https://app.example/billing",
    futureRequestField: true,
  };
  const result = StripeCheckoutSessionRequestSchema.safeParse(input);

  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.data as unknown).toBe(input);
  }
  expect(isStripeCheckoutSessionRequest(input)).toBe(true);
  expect(isStripeCheckoutSessionRequest({})).toBe(false);
  expect(
    isStripeCheckoutSessionRequest({ priceId: "price_1", returnUrl: 5 }),
  ).toBe(false);
});
