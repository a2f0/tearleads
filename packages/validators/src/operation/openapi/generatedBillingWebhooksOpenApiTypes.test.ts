import { test } from "bun:test";
import type {
  RevenueCatWebhookRequest,
  StripeWebhookRequest,
} from "../../request";
import type {
  ErrorResponse,
  RevenueCatWebhookResponse,
  StripeWebhookResponse,
} from "../../response";
import type {
  RevenueCatWebhookHeaders,
  StripeWebhookHeaders,
} from "../billingWebhooks";
import type { operations, paths } from "../generatedOpenApi";
import {
  assertType,
  type IsEqual,
  type JsonRequest,
  type JsonResponse,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type RevenueCatOperation = operations["billing.revenuecat.webhook.receive"];
type StripeOperation = operations["billing.stripe.webhook.receive"];

test("generated OpenAPI types match billing webhook contracts", () => {
  assertType<
    IsEqual<paths["/billing/revenuecat/webhook"]["post"], RevenueCatOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonRequest<RevenueCatOperation>>,
      NormalizeWireType<RevenueCatWebhookRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        NonNullable<RevenueCatOperation["parameters"]["header"]>
      >,
      NormalizeWireType<RevenueCatWebhookHeaders>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<RevenueCatOperation, 200>>,
      NormalizeWireType<RevenueCatWebhookResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<RevenueCatOperation, 400>>,
      NormalizeWireType<ErrorResponse>
    >
  >();

  assertType<
    IsEqual<paths["/billing/stripe/webhook"]["post"], StripeOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonRequest<StripeOperation>>,
      NormalizeWireType<StripeWebhookRequest>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<NonNullable<StripeOperation["parameters"]["header"]>>,
      NormalizeWireType<StripeWebhookHeaders>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<JsonResponse<StripeOperation, 200>>,
      NormalizeWireType<StripeWebhookResponse>
    >
  >();
});
