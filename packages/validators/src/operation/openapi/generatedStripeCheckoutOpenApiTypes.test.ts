import { test } from "bun:test";
import type { StripeCheckoutSessionRequest } from "../../request";
import type {
  ErrorResponse,
  StripeCancelResponse,
  StripeCheckoutIntentResponse,
  StripeCheckoutOptionsResponse,
  StripeCheckoutSessionResponse,
} from "../../response";
import {
  assertTypes,
  type PathResponseWireEqual,
  type RequestWireEqual,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match Stripe checkout contracts", () => {
  assertTypes<
    [
      PathResponseWireEqual<
        "/organizations/{organizationId}/billing/stripe/options",
        "get",
        "organizations.billing.stripe.options.get",
        StripeCheckoutOptionsResponse
      >,
      ResponseWireEqual<
        "organizations.billing.stripe.checkout.create",
        StripeCheckoutIntentResponse
      >,
      ResponseWireEqual<
        "organizations.billing.stripe.checkout.create",
        ErrorResponse,
        503
      >,
      RequestWireEqual<
        "organizations.billing.stripe.checkoutSession.create",
        StripeCheckoutSessionRequest
      >,
      ResponseWireEqual<
        "organizations.billing.stripe.checkoutSession.create",
        StripeCheckoutSessionResponse
      >,
      ResponseWireEqual<
        "organizations.billing.stripe.cancel",
        StripeCancelResponse
      >,
    ]
  >();
});
