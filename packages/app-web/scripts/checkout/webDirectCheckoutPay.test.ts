import { expect, mock, test } from "bun:test";
import { stripStripeRedirectParams } from "../../src/stripeRedirectParams";
import { createWebDirectCheckout } from "../../src/webDirectCheckout";
import {
  APPEARANCE,
  fakeStripe,
  host,
  PRICE,
  withKey,
} from "./webDirectCheckout.testUtils";

/**
 * Nothing exists on the server until the buyer pays: the form mounts for the
 * shown Price alone, and Pay validates it, has the server start the
 * subscription, then confirms that subscription's payment.
 */

function mountWith(stripe: unknown) {
  return withKey(() =>
    createWebDirectCheckout(() => Promise.resolve(stripe as never)),
  ).mount({
    host: host(),
    price: PRICE,
    onBillingEmailChange: () => undefined,
    onReady: () => undefined,
    onLoadError: () => undefined,
    appearance: APPEARANCE,
  });
}

test("the form mounts for the shown Price, card only, before any intent", async () => {
  const { elementsOptions, stripe } = fakeStripe();
  await mountWith(stripe);

  expect(elementsOptions[0]).toMatchObject({
    mode: "subscription",
    amount: 500,
    currency: "usd",
    allowedPaymentMethodTypes: ["card"],
  });
  expect(elementsOptions[0]).not.toHaveProperty("clientSecret");
});

test("Pay confirms the payment the server started, after the form validates", async () => {
  const { confirmInputs, stripe } = fakeStripe();
  const session = await mountWith(stripe);
  const startPayment = mock(() => Promise.resolve("pi_started"));

  expect(await session.confirm(startPayment)).toEqual({ kind: "succeeded" });
  expect(startPayment).toHaveBeenCalledTimes(1);
  expect(confirmInputs).toMatchObject([{ clientSecret: "pi_started" }]);
});

test("switching plans re-prices the open form, and Pay confirms the new start", async () => {
  const { confirmInputs, elementsUpdates, stripe } = fakeStripe();
  const session = await mountWith(stripe);

  session.updatePrice({ amount: 1_000, currency: "usd" });

  expect(elementsUpdates).toEqual([{ amount: 1_000, currency: "usd" }]);
  expect(await session.confirm(() => Promise.resolve("pi_team"))).toEqual({
    kind: "succeeded",
  });
  expect(confirmInputs).toMatchObject([{ clientSecret: "pi_team" }]);

  // A form the buyer left cannot be re-priced.
  session.unmount();
  session.updatePrice({ amount: 2_000, currency: "usd" });
  expect(elementsUpdates).toHaveLength(1);
});

test("an invalid form is a decline and starts nothing on the server", async () => {
  const { confirmInputs, stripe } = fakeStripe({
    submitError: {
      type: "validation_error",
      message: "Your card number is incomplete.",
    },
  });
  const session = await mountWith(stripe);
  const startPayment = mock(() => Promise.resolve("pi_started"));

  expect(await session.confirm(startPayment)).toEqual({
    kind: "declined",
    message: "Your card number is incomplete.",
  });
  expect(startPayment).not.toHaveBeenCalled();
  expect(confirmInputs).toEqual([]);
});

test("a refused start rejects with the server's error and confirms nothing", async () => {
  const { confirmInputs, stripe } = fakeStripe();
  const session = await mountWith(stripe);
  const refusal = Object.assign(new Error("price changed"), {
    code: "billing_checkout_price_changed",
  });

  await expect(session.confirm(() => Promise.reject(refusal))).rejects.toBe(
    refusal,
  );
  expect(confirmInputs).toEqual([]);
});

test("leaving while the form validates starts nothing on the server", async () => {
  const { confirmInputs, stripe } = fakeStripe();
  const session = await mountWith(stripe);
  const startPayment = mock(() => Promise.resolve("pi_started"));
  // `confirm` is now awaiting `elements.submit()`.
  const outcome = session.confirm(startPayment);

  session.unmount();

  expect(await outcome).toEqual({ kind: "cancelled" });
  expect(startPayment).not.toHaveBeenCalled();
  expect(confirmInputs).toEqual([]);
});

test("leaving while the server starts the payment confirms nothing", async () => {
  const { confirmInputs, stripe } = fakeStripe();
  const session = await mountWith(stripe);
  const entered = Promise.withResolvers<void>();
  const started = Promise.withResolvers<string>();
  const outcome = session.confirm(() => {
    entered.resolve();
    return started.promise;
  });
  // The form validated and the server is starting the subscription.
  await entered.promise;

  session.unmount();
  started.resolve("pi_started");

  expect(await outcome).toEqual({ kind: "cancelled" });
  expect(confirmInputs).toEqual([]);
});

test("a declined card can be retried with another Pay", async () => {
  let declines = 1;
  const { confirmInputs, stripe } = fakeStripe();
  const confirmPayment = stripe.confirmPayment;
  stripe.confirmPayment = async (input: unknown) => {
    const result = await confirmPayment(input);
    if (declines > 0) {
      declines -= 1;
      return {
        error: { type: "card_error", message: "Your card was declined." },
      };
    }
    return result;
  };
  const session = await mountWith(stripe);
  const startPayment = () => Promise.resolve("pi_started");

  expect(await session.confirm(startPayment)).toEqual({
    kind: "declined",
    message: "Your card was declined.",
  });
  expect(await session.confirm(startPayment)).toEqual({ kind: "succeeded" });
  expect(confirmInputs).toHaveLength(2);
});

test("confirmPayment rejects non-terminal PaymentIntent statuses and allows processing", async () => {
  const { stripe } = fakeStripe();
  stripe.confirmPayment = async () => ({
    paymentIntent: { status: "requires_action" },
  });
  const session = await mountWith(stripe);
  await expect(
    session.confirm(() => Promise.resolve("pi_action")),
  ).rejects.toThrow("The payment could not be completed.");

  stripe.confirmPayment = async () => ({
    paymentIntent: { status: "requires_payment_method" },
  });
  expect(await session.confirm(() => Promise.resolve("pi_retry"))).toEqual({
    kind: "declined",
    message: "Your card could not be charged.",
  });

  stripe.confirmPayment = async () => ({
    paymentIntent: { status: "processing" },
  });
  expect(await session.confirm(() => Promise.resolve("pi_processing"))).toEqual(
    { kind: "succeeded" },
  );
});

test("rejections thrown after unmount during submit or confirm resolve as cancelled", async () => {
  const submitDeferred = Promise.withResolvers<never>();
  const { stripe } = fakeStripe();
  const origElements = stripe.elements;
  stripe.elements = (opts: unknown) => {
    const els = origElements(opts);
    return { ...els, submit: () => submitDeferred.promise };
  };
  const session = await mountWith(stripe);
  const promise = session.confirm(() => Promise.resolve("pi_secret"));
  session.unmount();
  submitDeferred.reject(new Error("Element destroyed"));
  expect(await promise).toEqual({ kind: "cancelled" });

  const confirmDeferred = Promise.withResolvers<never>();
  const { stripe: stripe2 } = fakeStripe();
  stripe2.confirmPayment = () => confirmDeferred.promise;
  const session2 = await mountWith(stripe2);
  const entered = Promise.withResolvers<void>();
  const promise2 = session2.confirm(() => {
    entered.resolve();
    return Promise.resolve("pi_secret");
  });
  await entered.promise;
  await Promise.resolve();
  session2.unmount();
  confirmDeferred.reject(new Error("Element destroyed during confirm"));
  expect(await promise2).toEqual({ kind: "cancelled" });

  const incompleteDeferred = Promise.withResolvers<{
    paymentIntent: { status: string };
  }>();
  const { stripe: stripe3 } = fakeStripe();
  stripe3.confirmPayment = () => incompleteDeferred.promise;
  const session3 = await mountWith(stripe3);
  const entered3 = Promise.withResolvers<void>();
  const promise3 = session3.confirm(() => {
    entered3.resolve();
    return Promise.resolve("pi_secret");
  });
  await entered3.promise;
  await Promise.resolve();
  session3.unmount();
  incompleteDeferred.resolve({ paymentIntent: { status: "requires_action" } });
  expect(await promise3).toEqual({ kind: "cancelled" });
});

test("stripStripeRedirectParams removes sensitive Stripe query parameters via replaceState", () => {
  const replaced: string[] = [];
  stripStripeRedirectParams(
    {
      href: "https://app.example/billing?tab=plans&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_abc&redirect_status=succeeded#top",
    },
    {
      replaceState: (_state, _unused, url) => {
        replaced.push(String(url));
      },
      state: null,
    },
  );
  expect(replaced).toEqual(["/billing?tab=plans#top"]);
});
