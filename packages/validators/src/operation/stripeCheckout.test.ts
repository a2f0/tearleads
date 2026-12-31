import { expect, test } from "bun:test";
import { StripeCheckoutSessionRequestSchema } from "../request";
import {
  BillingErrorResponseSchema,
  StripeCancelResponseSchema,
  StripeCheckoutErrorResponseSchema,
  StripeCheckoutIntentResponseSchema,
  StripeCheckoutOptionsResponseSchema,
  StripeCheckoutSessionResponseSchema,
} from "../response";
import { stripeReturnUrlOriginRefinement } from "../stripeCheckoutRefinements";
import { openApiDocument } from "./openapi/openApi";
import { OrganizationPathParamsSchema } from "./organizations";
import {
  cancelStripeSubscriptionOperation,
  createStripeCheckoutOperation,
  createStripeCheckoutSessionOperation,
  getStripeCheckoutOptionsOperation,
  StripeCheckoutPathParamsSchema,
} from "./stripeCheckout";

const organizationId = "11111111-1111-4111-8111-111111111111";

test("Stripe checkout operations own their wire contracts", () => {
  expect(getStripeCheckoutOptionsOperation).toMatchObject({
    auth: "session",
    method: "GET",
    responses: { 200: StripeCheckoutOptionsResponseSchema },
  });
  expect(createStripeCheckoutOperation.responses[200]).toBe(
    StripeCheckoutIntentResponseSchema,
  );
  expect(createStripeCheckoutSessionOperation).toMatchObject({
    body: StripeCheckoutSessionRequestSchema,
    responses: { 200: StripeCheckoutSessionResponseSchema },
  });
  expect(cancelStripeSubscriptionOperation.responses[200]).toBe(
    StripeCancelResponseSchema,
  );
});

test("Stripe checkout operations document handler failures", () => {
  expect(getStripeCheckoutOptionsOperation.failureStatuses).toEqual([
    400, 401, 403, 404, 409, 500, 502, 503,
  ]);
  expect(createStripeCheckoutOperation.failureStatuses).toEqual([
    400, 401, 403, 404, 409, 500, 502, 503,
  ]);
  expect(createStripeCheckoutSessionOperation.failureStatuses).toEqual([
    400, 401, 403, 404, 409, 500, 502, 503,
  ]);
  expect(cancelStripeSubscriptionOperation.failureStatuses).toEqual([
    400, 401, 403, 404, 500, 502, 503,
  ]);
  expect(getStripeCheckoutOptionsOperation.failureResponses[409]).toBe(
    BillingErrorResponseSchema,
  );
  for (const operation of [
    createStripeCheckoutOperation,
    createStripeCheckoutSessionOperation,
  ]) {
    expect(operation.failureResponses[409]).toBe(
      StripeCheckoutErrorResponseSchema,
    );
  }
});

test("Stripe checkout operations share canonical organization paths", () => {
  expect(StripeCheckoutPathParamsSchema).toBe(OrganizationPathParamsSchema);
  expect(
    StripeCheckoutPathParamsSchema.safeParse({ organizationId }).success,
  ).toBe(true);
  expect(
    StripeCheckoutPathParamsSchema.safeParse({ organizationId: "invalid" })
      .success,
  ).toBe(false);
});

test("hosted Stripe operations declare dynamic return URL validation", () => {
  expect(createStripeCheckoutSessionOperation.runtimeRefinements).toEqual([
    stripeReturnUrlOriginRefinement,
  ]);
  expect(
    openApiDocument.paths[createStripeCheckoutSessionOperation.path]?.post?.[
      "x-tearleads-runtime-refinements"
    ],
  ).toEqual([stripeReturnUrlOriginRefinement]);
});
