import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { CHECKOUT_LABELS } from "../billing/checkoutCopy";
import {
  isValidBillingManagementUrl,
  isValidStripeCheckoutUrl,
} from "./billingUrlValidation";
import { useOpenStripePage } from "./directCheckoutActions";

const originalOpen = globalThis.open;

afterEach(() => {
  cleanup();
  globalThis.open = originalOpen;
});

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

test("useOpenStripePage closes the blank tab, logs, and refuses an invalid hosted URL", async () => {
  const closed = mock(() => undefined);
  const assign = mock(() => undefined);
  globalThis.open = mock(() => ({
    close: closed,
    location: { assign },
  })) as unknown as typeof globalThis.open;

  const events: unknown[] = [];
  const logged: unknown[] = [];
  const machine = {
    current: { kind: "idle" } as never,
    send: (event: unknown) => {
      events.push(event);
      if (
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "open-stripe"
      ) {
        return {
          attempt: 7,
          kind: "opening-stripe",
          plan: { priceId: "price_solo" },
        };
      }
      return null;
    },
  };
  const { result } = renderHook(() =>
    useOpenStripePage(machine as never, {
      logError: (message) => logged.push(message),
      onPaid: () => undefined,
      organizationId: "org-1",
      reloadOptions: () => undefined,
      tearleads: {
        organizations: {
          createStripeCheckoutSession: async () => ({
            url: "https://evil.example/phish",
          }),
        },
      } as never,
    }),
  );

  act(() => result.current());
  await Promise.resolve();
  await Promise.resolve();

  expect(closed).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();
  expect(logged).toEqual(["Refused invalid hosted Stripe checkout URL"]);
  expect(events).toContainEqual({
    attempt: 7,
    error: CHECKOUT_LABELS.payOnStripeUnavailable,
    type: "stripe-refused",
  });
});
