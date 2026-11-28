import type { Stripe, StripeElements } from "@stripe/stripe-js";
// The `/pure` entry is deliberate: importing the main entry downloads
// Stripe.js (and its fraud-signal beacons) as an import side effect, which
// would run at app startup for every visitor since this module is imported
// from the web shell's entry point. `/pure` defers the fetch to the first
// `loadStripe` call, i.e. the first time a buyer opens the checkout. The type
// import above has no runtime cost and stays on the main entry.
import { loadStripe } from "@stripe/stripe-js/pure";
import {
  createUnavailableDirectCheckout,
  type DirectCheckoutCapability,
  type DirectCheckoutConfirmation,
  type DirectCheckoutSession,
} from "@tearleads/client-sdk";
import { toStripeAppearance } from "./stripeAppearance";
import {
  INITIAL_STRIPE_FORM_LOAD,
  type StripeFormElement,
  type StripeFormLoadEvent,
  transitionStripeFormLoad,
} from "./stripeFormLoadState";

/**
 * Stripe-backed {@link DirectCheckoutCapability} for the web shell (issue
 * #1654): mounts Stripe's Contact Details (billing email) and Payment Elements
 * into an element the app owns, so the form inherits the app's own look
 * rather than the provider's.
 *
 * The fields themselves remain Stripe-hosted iframes — that is what keeps us
 * in PCI SAQ A — but Stripe's Appearance API accepts the app's resolved theme
 * tokens, including font family and input padding, which the RevenueCat Web
 * Billing checkout does not expose.
 */

/** Publishable key, inlined at build time by `bun build --env='BUN_PUBLIC_*'`. */
function readPublishableKey(): string | undefined {
  const value = process.env.BUN_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface ConfirmOutcome {
  readonly error?: { type?: string; message?: string } | undefined;
  readonly paymentIntent?: { readonly status?: string } | undefined;
}

const ACCEPTED_INTENT_STATUSES = new Set(["processing", "succeeded"]);

function isAcceptedConfirmOutcome(outcome: ConfirmOutcome): boolean {
  // When Stripe.js returns neither an error nor a PaymentIntent (e.g., an
  // immediate redirect or minimal test stub), treat it as accepted.
  return (
    !outcome.error &&
    (outcome.paymentIntent?.status === undefined ||
      ACCEPTED_INTENT_STATUSES.has(outcome.paymentIntent.status))
  );
}

/**
 * Normalizes a confirm outcome. Stripe reports buyer-facing problems
 * (`card_error`, `validation_error`) as a resolved error rather than a throw;
 * everything else is a real failure the caller should surface as such.
 */
function toConfirmation(outcome: ConfirmOutcome): DirectCheckoutConfirmation {
  if (isAcceptedConfirmOutcome(outcome)) {
    return { kind: "succeeded" };
  }
  const { error, paymentIntent } = outcome;
  if (!error) {
    if (paymentIntent?.status === "requires_payment_method") {
      return {
        kind: "declined",
        message: "Your card could not be charged.",
      };
    }
    throw new Error("The payment could not be completed.");
  }
  if (error.type === "card_error" || error.type === "validation_error") {
    return {
      kind: "declined",
      message: error.message ?? "Your card could not be charged.",
    };
  }
  throw new Error(error.message ?? "The payment could not be completed.");
}

/**
 * Where Stripe sends the buyer back if a 3-D Secure step insists on a
 * full-page redirect rather than the usual modal. Read at confirm time, not
 * at mount: the panel's URL can change while the form is open, and there is
 * no `location` outside a browser.
 */
function currentReturnUrl(): string | undefined {
  return globalThis.location?.href;
}

const MISSING_BILLING_EMAIL = "Enter a billing email.";

/**
 * Destroys whichever of this group's elements exist (their iframes go with
 * them) and removes only the given wrappers: the host is the app's, and a
 * replacement session may share it.
 */
function releaseElements(
  elements: StripeElements,
  wrappers: readonly HTMLElement[],
): void {
  elements.getElement("contactDetails")?.destroy();
  elements.getElement("payment")?.destroy();
  for (const wrapper of wrappers) {
    wrapper.remove();
  }
}

type MountCallbacks = Pick<
  Parameters<DirectCheckoutCapability["mount"]>[0],
  "onBillingEmailChange" | "onLoadError" | "onReady"
>;

/**
 * The two Stripe elements share one Elements group and one host: the Contact
 * Details element (Stripe's own email field) above the Payment Element, so
 * the email reads as part of Stripe's form rather than an app field on top.
 */
function mountElements(
  elements: StripeElements,
  host: HTMLElement,
  callbacks: MountCallbacks,
): {
  readonly billingEmail: () => string | null;
  readonly wrappers: readonly HTMLElement[];
} {
  const doc = host.ownerDocument;
  const emailHost = doc.createElement("div");
  const paymentHost = doc.createElement("div");
  // Append, never replace: an abandoned mount and its replacement can share
  // one host (both awaiting the same script load), and each session must own
  // only its own wrappers.
  host.append(emailHost, paymentHost);
  const wrappers = [emailHost, paymentHost];

  const load = trackFormLoad(callbacks);
  let billingEmail: string | null = null;
  try {
    const contact = elements.create("contactDetails");
    contact.on("change", (event) => {
      const email = event.value.email.trim();
      billingEmail = event.complete && email.length > 0 ? email : null;
      callbacks.onBillingEmailChange(billingEmail);
    });
    contact.on("ready", load.ready("contactDetails"));
    contact.on("loaderror", load.failed);
    contact.mount(emailHost);
    // The email belongs to the Contact Details element above, not the card
    // form; `never` here obliges confirm to send it explicitly.
    const payment = elements.create("payment", {
      fields: { billingDetails: { email: "never" } },
    });
    payment.on("ready", load.ready("payment"));
    payment.on("loaderror", load.failed);
    payment.mount(paymentHost);
  } catch (mountError) {
    // No session exists to unmount a half-built form; a retry would stack a
    // second email field above the leftover one.
    releaseElements(elements, wrappers);
    throw mountError;
  }
  return { billingEmail: () => billingEmail, wrappers };
}

/**
 * Runs the form-load machine (`stripeFormLoadState.ts`) and its entry
 * effects: the host hears `onReady` once, or `onLoadError` once.
 */
function trackFormLoad(callbacks: MountCallbacks): {
  readonly ready: (element: StripeFormElement) => () => void;
  readonly failed: (event: { readonly error: unknown }) => void;
} {
  let state = INITIAL_STRIPE_FORM_LOAD;
  const send = (event: StripeFormLoadEvent) => {
    const next = transitionStripeFormLoad(state, event);
    if (next === state) {
      return;
    }
    state = next;
    if (next.status === "ready") {
      callbacks.onReady();
    } else if (event.type === "element-failed") {
      // Stripe reports a plain object; an Error carries it to diagnostics.
      callbacks.onLoadError(
        new Error("The payment form could not be loaded.", {
          cause: event.error,
        }),
      );
    }
  };
  return {
    ready: (element) => () => send({ type: "element-ready", element }),
    failed: (event) => send({ type: "element-failed", error: event.error }),
  };
}

const CANCELLED: DirectCheckoutConfirmation = { kind: "cancelled" };

/** Confirms the server-started payment with what the buyer entered. */
async function confirmStartedPayment(
  stripe: Stripe,
  elements: StripeElements,
  clientSecret: string,
  email: string,
): Promise<ConfirmOutcome> {
  const returnUrl = currentReturnUrl();
  const result = await stripe.confirmPayment({
    elements,
    clientSecret,
    // Stay in the panel: only redirect for payment methods that require it,
    // which a card does not — the server pins the subscription to card, so
    // nothing redirect-based can be offered here.
    redirect: "if_required",
    // Stripe.js rejects the confirm outright if a redirect DOES become
    // necessary and no return_url was given, which the buyer would see as a
    // generic failure. Returning to the current page is right: the webhook
    // has already recorded the outcome by the time they land.
    confirmParams: {
      payment_method_data: { billing_details: { email } },
      ...(returnUrl ? { return_url: returnUrl } : {}),
    },
  });
  return {
    error: result.error,
    paymentIntent: result.paymentIntent,
  };
}

async function submitMountedElements(
  elements: StripeElements,
  isUnmounted: () => boolean,
): Promise<
  | { readonly kind: "ok" }
  | {
      readonly kind: "result";
      readonly confirmation: DirectCheckoutConfirmation;
    }
> {
  try {
    const { error } = await elements.submit();
    if (isUnmounted()) {
      return { kind: "result", confirmation: CANCELLED };
    }
    if (error) {
      return { kind: "result", confirmation: toConfirmation({ error }) };
    }
    return { kind: "ok" };
  } catch (submitError) {
    if (isUnmounted()) {
      return { kind: "result", confirmation: CANCELLED };
    }
    throw submitError;
  }
}

async function confirmWithUnmountGuard(
  stripe: Stripe,
  elements: StripeElements,
  clientSecret: string,
  email: string,
  isUnmounted: () => boolean,
): Promise<DirectCheckoutConfirmation> {
  try {
    const outcome = await confirmStartedPayment(
      stripe,
      elements,
      clientSecret,
      email,
    );
    // Check unmount BEFORE mapping: `toConfirmation` throws for non-buyer
    // errors or incomplete statuses. Only a confirm that already charged the
    // card is still reported after unmount.
    if (isUnmounted() && !isAcceptedConfirmOutcome(outcome)) {
      return CANCELLED;
    }
    return toConfirmation(outcome);
  } catch (confirmError) {
    if (isUnmounted()) {
      return CANCELLED;
    }
    throw confirmError;
  }
}

function createSession(
  stripe: Stripe,
  elements: StripeElements,
  mounted: ReturnType<typeof mountElements>,
): DirectCheckoutSession {
  let unmounted = false;
  const isUnmounted = () => unmounted;
  return {
    async confirm(startPayment) {
      if (unmounted) {
        return CANCELLED;
      }
      // The host gates Pay on a complete email, but the session must not
      // trust that: Stripe would reject a confirm without one anyway.
      const email = mounted.billingEmail();
      if (!email) {
        return { kind: "declined", message: MISSING_BILLING_EMAIL };
      }
      // Stripe validates the form before anything starts on the server, so
      // an incomplete card never creates a subscription.
      const submitted = await submitMountedElements(elements, isUnmounted);
      if (submitted.kind === "result") {
        return submitted.confirmation;
      }
      const clientSecret = await startPayment();
      // A buyer who walked away while the server started the subscription
      // leaves it unpaid; their next Pay resumes or replaces it.
      if (unmounted) {
        return CANCELLED;
      }
      return confirmWithUnmountGuard(
        stripe,
        elements,
        clientSecret,
        email,
        isUnmounted,
      );
    },
    updatePrice(price) {
      if (unmounted) {
        return;
      }
      // The deferred-mode amount is display and validation only; the
      // buyer's entered card and email stay in place.
      elements.update({ amount: price.amount, currency: price.currency });
    },
    unmount() {
      unmounted = true;
      releaseElements(elements, mounted.wrappers);
    },
  };
}

/**
 * Just the call signature of `loadStripe`, so tests can inject a plain
 * function: the `/pure` entry's export also carries `setLoadParameters`,
 * which this capability never calls.
 */
type LoadStripeFn = (publishableKey: string) => Promise<Stripe | null>;

export function createWebDirectCheckout(
  loadStripeImpl: LoadStripeFn = loadStripe,
): DirectCheckoutCapability {
  const publishableKey = readPublishableKey();
  if (!publishableKey) {
    return createUnavailableDirectCheckout();
  }

  // Load once per capability, not per mount: the promise keeps concurrent
  // mounts from racing the script fetch.
  let stripePromise: Promise<Stripe | null> | undefined;

  return {
    isAvailable: true,
    async mount({ host, price, appearance, ...callbacks }) {
      stripePromise = stripePromise ?? loadStripeImpl(publishableKey);
      // `loadStripe` REJECTS when the script cannot be fetched (blocked by an
      // extension, offline) and resolves null only where there is no `window`.
      // Both must become the same buyer-facing failure rather than an
      // unhandled rejection. Clearing the cached promise lets this capability
      // try again, though stripe-js memoizes its own script load internally,
      // so a retry within the same page will usually replay the failure — a
      // reload is the real remedy, and the message says "could not be loaded"
      // rather than promising a retry will work.
      let stripe: Stripe | null;
      try {
        stripe = await stripePromise;
      } catch (loadError) {
        stripePromise = undefined;
        console.error("Failed to load the Stripe script:", loadError);
        throw new Error("The payment form could not be loaded.");
      }
      if (!stripe) {
        stripePromise = undefined;
        throw new Error("The payment form could not be loaded.");
      }
      // Deferred mode: the form mounts for `price` before the server starts
      // anything, and the PaymentIntent arrives at Pay. Stripe does not
      // check this amount against that PaymentIntent; the server starts only
      // the chosen plan's Price, which the host keeps this amount equal to.
      const elements = stripe.elements({
        mode: "subscription",
        amount: price.amount,
        currency: price.currency,
        // The server pins the subscription to card; any other method would
        // fail at confirm.
        allowedPaymentMethodTypes: ["card"],
        appearance: toStripeAppearance(appearance),
      });
      const mounted = mountElements(elements, host, callbacks);
      return createSession(stripe, elements, mounted);
    },
  };
}
