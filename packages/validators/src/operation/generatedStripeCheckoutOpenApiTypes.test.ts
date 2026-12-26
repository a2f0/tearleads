import { test } from "bun:test";
import type { StripeCheckoutSessionRequest } from "../request";
import type {
  ErrorResponse,
  StripeCancelResponse,
  StripeCheckoutIntentResponse,
  StripeCheckoutOptionsResponse,
  StripeCheckoutSessionResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsEqual,
  type JsonRequest,
  type JsonResponse,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type OptionsOperation = operations["organizations.billing.stripe.options.get"];
type CheckoutOperation =
  operations["organizations.billing.stripe.checkout.create"];
type SessionOperation =
  operations["organizations.billing.stripe.checkoutSession.create"];
type CancelOperation = operations["organizations.billing.stripe.cancel"];

test("generated OpenAPI types match Stripe checkout contracts", () => {
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing/stripe/options"]["get"],
      OptionsOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<OptionsOperation, 200>>,
      NormalizeWireType<StripeCheckoutOptionsResponse>
    >
  >();

  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<CheckoutOperation, 200>>,
      NormalizeWireType<StripeCheckoutIntentResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<CheckoutOperation, 503>>,
      NormalizeWireType<ErrorResponse>
    >
  >();

  assertType<
    IsEqual<
      NormalizeWireType<JsonRequest<SessionOperation>>,
      NormalizeWireType<StripeCheckoutSessionRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<SessionOperation, 200>>,
      NormalizeWireType<StripeCheckoutSessionResponse>
    >
  >();

  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<CancelOperation, 200>>,
      NormalizeWireType<StripeCancelResponse>
    >
  >();
});
