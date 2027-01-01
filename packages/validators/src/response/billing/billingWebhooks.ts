import { z } from "zod";
import { loosePlainObject, schemaGuard } from "../../schema";

export const RevenueCatWebhookResponseSchema = loosePlainObject({
  received: z.literal(true),
  outcome: z.literal(["applied", "duplicate", "ignored"]),
});

export type RevenueCatWebhookResponse = z.infer<
  typeof RevenueCatWebhookResponseSchema
>;

export const StripeWebhookResponseSchema = loosePlainObject({
  received: z.literal(true),
  outcome: z.literal(["associated", "ignored", "reconciled"]),
});

export type StripeWebhookResponse = z.infer<typeof StripeWebhookResponseSchema>;

export const isRevenueCatWebhookResponse = schemaGuard(
  RevenueCatWebhookResponseSchema,
);

export const isStripeWebhookResponse = schemaGuard(StripeWebhookResponseSchema);
