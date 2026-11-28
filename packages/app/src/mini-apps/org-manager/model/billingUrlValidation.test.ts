import { expect, test } from "bun:test";
import {
  isValidBillingManagementUrl,
  isValidStripeCheckoutUrl,
} from "./billingUrlValidation";

test("isValidStripeCheckoutUrl accepts only HTTPS stripe.com hosts without credentials", () => {
  expect(
    isValidStripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_123"),
  ).toBe(true);
  expect(
    isValidStripeCheckoutUrl("https://billing.stripe.com/p/session/123"),
  ).toBe(true);

  for (const unsafe of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "http://checkout.stripe.com/c/pay/cs_123",
    "https://user:pass@checkout.stripe.com/c/pay/cs_123",
    "https://checkout.stripe.com.evil.example/pay",
    "https://evil.example/checkout.stripe.com",
    "file:///etc/passwd",
    "",
  ]) {
    expect(isValidStripeCheckoutUrl(unsafe)).toBe(false);
  }
});

test("isValidBillingManagementUrl accepts only HTTPS URLs without credentials", () => {
  expect(
    isValidBillingManagementUrl("https://apps.apple.com/account/subscriptions"),
  ).toBe(true);
  expect(
    isValidBillingManagementUrl(
      "https://play.google.com/store/account/subscriptions",
    ),
  ).toBe(true);

  for (const unsafe of [
    "javascript:alert(1)",
    "http://apps.apple.com/account/subscriptions",
    "https://user@apps.apple.com/account/subscriptions",
    "tel:+15551234567",
    "file:///etc/passwd",
    "",
  ]) {
    expect(isValidBillingManagementUrl(unsafe)).toBe(false);
  }
});
