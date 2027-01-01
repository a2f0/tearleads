import { expect, test } from "bun:test";
import { captureSanitizedDiagnosticsEvent } from "../../test/helpers/diagnostics/sentryTestHarness";
import { StripeApiError } from "../billing/stripeHttp";

test.each([false, true])(
  "Stripe failures retain their safe type (wrapped: %p)",
  async (wrapped) => {
    const secret = "SYNTHETIC_PRIVATE_STRIPE_OPERATION";
    const failure = new StripeApiError(secret, 429);
    const error = wrapped ? new Error(secret, { cause: failure }) : failure;
    const event = await captureSanitizedDiagnosticsEvent({
      error,
      operation: "billing.seat-sync",
      secret,
      source: "background-error",
    });
    expect(event.tags?.api_error_status).toBe("429");
    expect(event.exception?.values[0]?.value).toBe(
      "API Stripe seat synchronization failed [HTTP 429]",
    );
    if (wrapped) expect(event.tags?.api_cause_type).toBe("StripeApiError");
    else expect(event.exception?.values[0]?.type).toBe("StripeApiError");
  },
);
