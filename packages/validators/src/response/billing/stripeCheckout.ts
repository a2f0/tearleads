import { z } from "zod";
import { BILLING_ERROR_CODES, SyncBillingTierIdSchema } from "../../billing";
import {
  arraySchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  schemaGuard,
} from "../../schema";

/**
 * Responses for direct Stripe checkout. Amounts remain in the currency's minor
 * unit exactly as Stripe reports them; clients own display formatting.
 */

/** One purchasable sync option, shaped for display in the billing panel. */
export const StripeSyncOptionResponseSchema = loosePlainObject({
  tierId: SyncBillingTierIdSchema,
  seatLimit: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  priceId: nonEmptyStringSchema,
  productName: nonEmptyStringSchema,
  currency: nonEmptyStringSchema,
  /** Amount in the currency's minor unit; null if unpriced. */
  unitAmount: z.number().nullable(),
  /** Billing interval; null for a non-recurring price. */
  interval: z.string().nullable(),
  /** Number of intervals in one billing period; null when Stripe omits it. */
  intervalCount: boundedPositiveIntegerSchema(
    Number.MAX_SAFE_INTEGER,
  ).nullable(),
});

export type StripeSyncOptionResponse = z.infer<
  typeof StripeSyncOptionResponseSchema
>;

export const StripeCheckoutOptionsResponseSchema = loosePlainObject({
  options: arraySchema(StripeSyncOptionResponseSchema),
});

export type StripeCheckoutOptionsResponse = z.infer<
  typeof StripeCheckoutOptionsResponseSchema
>;

/** What the Payment Element needs to confirm one purchase. */
export const StripeCheckoutIntentResponseSchema = loosePlainObject({
  subscriptionId: nonEmptyStringSchema,
  clientSecret: nonEmptyStringSchema,
});

export type StripeCheckoutIntentResponse = z.infer<
  typeof StripeCheckoutIntentResponseSchema
>;

/** Why the checkout refused to start the subscription for the chosen plan. */
const StripeCheckoutErrorCodeSchema = z.literal([
  BILLING_ERROR_CODES.checkoutNoActiveMembers,
  BILLING_ERROR_CODES.checkoutPlanUnavailable,
  BILLING_ERROR_CODES.rosterOverCapacity,
]);

export const StripeCheckoutErrorResponseSchema = loosePlainObject({
  code: StripeCheckoutErrorCodeSchema.optional(),
  error: z.string(),
});

export type StripeCheckoutErrorResponse = z.infer<
  typeof StripeCheckoutErrorResponseSchema
>;

/** Unix seconds when sync ends, or null for an already-cancelling subscription. */
export const StripeCancelResponseSchema = loosePlainObject({
  cancelAt: z.number().nullable(),
});

export type StripeCancelResponse = z.infer<typeof StripeCancelResponseSchema>;

/**
 * How a plan change took effect: `upgraded` was paid and applies now,
 * `scheduled` applies at renewal, and `kept` keeps the current plan,
 * cancelling any scheduled change.
 */
const StripePlanChangeSchema = z.literal(["upgraded", "scheduled", "kept"]);

export type StripePlanChange = z.infer<typeof StripePlanChangeSchema>;

export const StripePlanChangeResponseSchema = loosePlainObject({
  change: StripePlanChangeSchema,
});

export type StripePlanChangeResponse = z.infer<
  typeof StripePlanChangeResponseSchema
>;

/** Why the plan was not changed. */
const StripePlanChangeErrorCodeSchema = z.literal([
  BILLING_ERROR_CODES.planChangePaymentFailed,
  BILLING_ERROR_CODES.planChangeUnavailable,
]);

export const StripePlanChangeErrorResponseSchema = loosePlainObject({
  code: StripePlanChangeErrorCodeSchema.optional(),
  error: z.string(),
});

export type StripePlanChangeErrorResponse = z.infer<
  typeof StripePlanChangeErrorResponseSchema
>;

export const isStripePlanChangeResponse = schemaGuard(
  StripePlanChangeResponseSchema,
);

/** Hosted Stripe Checkout URL, or null when unavailable or ineligible. */
export const StripeCheckoutSessionResponseSchema = loosePlainObject({
  url: z.string().nullable(),
});

export type StripeCheckoutSessionResponse = z.infer<
  typeof StripeCheckoutSessionResponseSchema
>;

export const isStripeCancelResponse = schemaGuard(StripeCancelResponseSchema);

export const isStripeCheckoutSessionResponse = schemaGuard(
  StripeCheckoutSessionResponseSchema,
);

export const isStripeCheckoutOptionsResponse = schemaGuard(
  StripeCheckoutOptionsResponseSchema,
);

export const isStripeCheckoutIntentResponse = schemaGuard(
  StripeCheckoutIntentResponseSchema,
);
