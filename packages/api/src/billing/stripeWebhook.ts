import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  nonnegativeIntegerSchema,
  positiveIntegerSchema,
  readProviderField,
  readProviderObject,
  readProviderString,
  readStripeReferenceId,
  readUnixTimestamp,
} from "./providerPayloadSchema";
import {
  billingReasonSchema,
  embeddedLinesSchema,
  eventDataSchema,
  invoiceFieldsSchema,
  invoiceLineFieldsSchema,
  invoiceParentSubscriptionSchema,
  lineItemDetailsSchema,
  lineListDataSchema,
  lineListHasMoreSchema,
  lineParentSchema,
  linePeriodSchema,
  linePriceDetailsSchema,
  linePriceSchema,
  linePricingSchema,
  paidEventFieldsSchema,
  paidEventSchema,
  recurringFieldsSchema,
  statusTransitionsSchema,
  unitAmountDecimalSchema,
} from "./stripeWebhookSchema";

/**
 * Stripe webhook verification and event extraction for the direct web
 * checkout (issue #1654). Initial paid invoices trigger the RevenueCat
 * association; renewal invoices advance the durable Stripe seat period.
 * RevenueCat still mirrors entitlement lifecycle events after association.
 */

/** Environment variable holding the Stripe webhook signing secret (`whsec_…`). */
const STRIPE_WEBHOOK_SECRET_ENV = "STRIPE_WEBHOOK_SECRET";

/**
 * Reject events whose signature timestamp is older than this. Stripe signs
 * `${timestamp}.${payload}`, so the tolerance bounds replay of a captured
 * delivery.
 */
const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

export function readStripeWebhookSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const secret = env[STRIPE_WEBHOOK_SECRET_ENV]?.trim();
  return secret ? secret : null;
}

const MAX_SIGNATURE_HEADER_BYTES = 4096;
const MAX_SIGNATURE_PAIRS = 32;
const STRIPE_TIMESTAMP_PATTERN = /^\d+$/;
const STRIPE_V1_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function parseSignaturePair(pair: string): readonly [string, string] | null {
  const separator = pair.indexOf("=");
  if (separator <= 0) {
    return null;
  }
  return [pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()];
}

function parseStripeSignatureHeader(
  signatureHeader: string | undefined,
): { readonly rawTimestamp: string; readonly signatures: string[] } | null {
  if (!signatureHeader || signatureHeader.length > MAX_SIGNATURE_HEADER_BYTES) {
    return null;
  }
  const pairs = signatureHeader.split(",");
  if (pairs.length > MAX_SIGNATURE_PAIRS) {
    return null;
  }
  const timestamps: string[] = [];
  const signatures: string[] = [];
  for (const pair of pairs) {
    const parsed = parseSignaturePair(pair);
    if (!parsed) continue;
    const [key, value] = parsed;
    if (key === "t") {
      timestamps.push(value);
    } else if (key === "v1" && STRIPE_V1_HEX_PATTERN.test(value)) {
      signatures.push(value);
    }
  }
  const rawTimestamp = timestamps.length === 1 ? (timestamps[0] ?? null) : null;
  return rawTimestamp !== null &&
    STRIPE_TIMESTAMP_PATTERN.test(rawTimestamp) &&
    signatures.length > 0
    ? { rawTimestamp, signatures }
    : null;
}

/**
 * Verifies a `Stripe-Signature` header against the raw request body: HMAC
 * SHA-256 of `${t}.${payload}` with the endpoint secret must match one of the
 * `v1` signatures, and `t` must be within the replay tolerance. Comparison is
 * constant-time. Never throws — an unverifiable delivery is just `false`.
 */
export function verifyStripeSignature(input: {
  payload: string;
  signatureHeader: string | undefined;
  secret: string;
  nowMs?: number;
}): boolean {
  const parsed = parseStripeSignatureHeader(input.signatureHeader);
  if (!parsed) {
    return false;
  }
  const timestamp = Number(parsed.rawTimestamp);
  if (!Number.isSafeInteger(timestamp)) {
    return false;
  }
  const nowMs = input.nowMs ?? Date.now();
  if (Math.abs(nowMs - timestamp * 1000) > SIGNATURE_TOLERANCE_MS) {
    return false;
  }
  const expected = createHmac("sha256", input.secret)
    .update(`${parsed.rawTimestamp}.${input.payload}`)
    .digest();
  return parsed.signatures.some((signature) => {
    const presented = Buffer.from(signature, "hex");
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  });
}

export type StripeInvoiceBillingReason = z.output<typeof billingReasonSchema>;

export interface StripePaidInvoiceLineSnapshot {
  readonly currency: string | null;
  readonly id: string | null;
  readonly interval: string | null;
  readonly intervalCount: number | null;
  readonly periodEndsAt: Date | null;
  readonly periodStartsAt: Date | null;
  readonly priceId: string | null;
  readonly proration: boolean | null;
  readonly quantity: number | null;
  readonly subscriptionId: string | null;
  readonly subscriptionItemId: string | null;
  readonly unitAmount: number | null;
}

export interface StripePaidSubscriptionInvoice {
  readonly amountPaid: number | null;
  readonly billingReason: StripeInvoiceBillingReason;
  readonly currency: string | null;
  readonly invoiceId: string | null;
  readonly lines: readonly StripePaidInvoiceLineSnapshot[];
  readonly linesHasMore: boolean | null;
  readonly occurredAt: Date;
  readonly providerEventId: string | null;
  readonly subscriptionId: string;
}

interface StripePaidInvoiceLineListSnapshot {
  readonly hasMore: boolean | null;
  readonly lines: readonly StripePaidInvoiceLineSnapshot[];
}

function readBoolean(value: unknown): boolean | null {
  return readProviderField(z.boolean(), value);
}

/** An integer amount, or a decimal string whose fraction is all zeros. */
function readUnitAmount(value: unknown): number | null {
  const decimal = readProviderField(unitAmountDecimalSchema, value);
  return readProviderField(
    nonnegativeIntegerSchema,
    decimal === null ? value : Number(decimal),
  );
}

function readPositiveInteger(value: unknown): number | null {
  return readProviderField(positiveIntegerSchema, value);
}

function firstPresent<T>(
  values: readonly unknown[],
  reader: (value: unknown) => T | null,
): T | null {
  for (const value of values) {
    const parsed = reader(value);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

function extractPaidInvoiceLine(value: unknown): StripePaidInvoiceLineSnapshot {
  const line = readProviderObject(invoiceLineFieldsSchema, value);
  const oldPrice = readProviderObject(linePriceSchema, line.price);
  const pricing = readProviderObject(linePricingSchema, line.pricing);
  const priceDetails = readProviderObject(
    linePriceDetailsSchema,
    pricing.price_details,
  );
  const currentPrice = readProviderObject(linePriceSchema, priceDetails.price);
  const parent = readProviderObject(lineParentSchema, line.parent);
  const subscriptionItemDetails = readProviderObject(
    lineItemDetailsSchema,
    parent.subscription_item_details,
  );
  const invoiceItemDetails = readProviderObject(
    lineItemDetailsSchema,
    parent.invoice_item_details,
  );
  const recurrings = [
    oldPrice.recurring,
    currentPrice.recurring,
    priceDetails.recurring,
  ].map((recurring) => readProviderObject(recurringFieldsSchema, recurring));
  const period = readProviderObject(linePeriodSchema, line.period);
  const itemDetails = [line, subscriptionItemDetails, invoiceItemDetails];

  return {
    currency: firstPresent(
      [
        line.currency,
        oldPrice.currency,
        currentPrice.currency,
        priceDetails.currency,
      ],
      readProviderString,
    ),
    id: readProviderString(line.id),
    interval: firstPresent(
      recurrings.map((recurring) => recurring.interval),
      readProviderString,
    ),
    intervalCount: firstPresent(
      recurrings.map((recurring) => recurring.interval_count),
      readPositiveInteger,
    ),
    periodEndsAt: readUnixTimestamp(period.end),
    periodStartsAt: readUnixTimestamp(period.start),
    priceId: firstPresent(
      [line.price, priceDetails.price],
      readStripeReferenceId,
    ),
    proration: firstPresent(
      itemDetails.map((details) => details.proration),
      readBoolean,
    ),
    quantity: readPositiveInteger(line.quantity),
    subscriptionId: firstPresent(
      itemDetails.map((details) => details.subscription),
      readStripeReferenceId,
    ),
    subscriptionItemId: firstPresent(
      itemDetails.map((details) => details.subscription_item),
      readStripeReferenceId,
    ),
    unitAmount: firstPresent(
      [
        oldPrice.unit_amount,
        oldPrice.unit_amount_decimal,
        pricing.unit_amount_decimal,
        priceDetails.unit_amount_decimal,
        currentPrice.unit_amount,
        currentPrice.unit_amount_decimal,
      ],
      readUnitAmount,
    ),
  };
}

/** Parses either an invoice's embedded `lines` or a Stripe line-list page. */
export function extractPaidInvoiceLineList(
  value: unknown,
): StripePaidInvoiceLineListSnapshot {
  const embeddedLines = readProviderObject(embeddedLinesSchema, value).lines;
  const lineList = embeddedLines === undefined ? value : embeddedLines;
  return {
    hasMore:
      readProviderField(lineListHasMoreSchema, lineList)?.has_more ?? null,
    lines:
      readProviderField(lineListDataSchema, lineList)?.data.map(
        extractPaidInvoiceLine,
      ) ?? [],
  };
}

/** Extracts a paid invoice tied to a direct Stripe subscription. */
export function extractPaidSubscriptionInvoice(
  event: unknown,
  processingTime: Date = new Date(),
): StripePaidSubscriptionInvoice | null {
  if (!paidEventSchema.safeParse(event).success) {
    return null;
  }
  const eventFields = readProviderObject(paidEventFieldsSchema, event);
  const invoiceValue = readProviderObject(
    eventDataSchema,
    eventFields.data,
  ).object;
  const invoice = readProviderObject(invoiceFieldsSchema, invoiceValue);
  const billingReason = readProviderField(
    billingReasonSchema,
    invoice.billing_reason,
  );
  if (!billingReason) {
    return null;
  }
  const lineList = extractPaidInvoiceLineList(invoiceValue);
  const shared: Omit<StripePaidSubscriptionInvoice, "subscriptionId"> = {
    amountPaid: readProviderField(
      nonnegativeIntegerSchema,
      invoice.amount_paid,
    ),
    billingReason,
    currency: readProviderString(invoice.currency),
    invoiceId: readProviderString(invoice.id),
    lines: lineList.lines,
    linesHasMore: lineList.hasMore,
    occurredAt:
      readUnixTimestamp(
        readProviderObject(statusTransitionsSchema, invoice.status_transitions)
          .paid_at,
      ) ??
      readUnixTimestamp(eventFields.created) ??
      processingTime,
    providerEventId: readProviderString(eventFields.id),
  };
  const subscriptionId =
    readStripeReferenceId(invoice.subscription) ??
    readStripeReferenceId(
      readProviderField(invoiceParentSubscriptionSchema, invoice.parent)
        ?.subscription_details.subscription,
    );
  return subscriptionId ? { ...shared, subscriptionId } : null;
}
