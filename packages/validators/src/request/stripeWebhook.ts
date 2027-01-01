import type { z } from "zod";
import { plainObjectSchema, schemaGuard } from "../schema";

/** Any valid top-level Stripe event object; event variants are provider-owned. */
export const StripeWebhookRequestSchema = plainObjectSchema;

export type StripeWebhookRequest = z.infer<typeof StripeWebhookRequestSchema>;

export const isStripeWebhookRequest = schemaGuard(StripeWebhookRequestSchema);
