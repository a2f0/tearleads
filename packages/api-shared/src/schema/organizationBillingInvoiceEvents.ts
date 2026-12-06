import {
  bigint,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type OrganizationBillingInvoiceReason =
  | "automatic_pending_invoice_item_invoice"
  | "manual"
  | "quote_accept"
  | "subscription"
  | "subscription_create"
  | "subscription_cycle"
  | "subscription_threshold"
  | "subscription_update"
  | "upcoming";

/**
 * Immutable financial snapshots for paid direct-Stripe subscription invoices.
 *
 * Stripe may redeliver a webhook after any downstream failure. The unique
 * invoice id makes recording idempotent while preserving the first complete
 * snapshot observed for that paid invoice. Amounts use Stripe's provider minor
 * units without recomputation or floating-point conversion.
 */
export const organizationBillingInvoiceEvents = pgTable(
  "organization_billing_invoice_events",
  {
    /** Row id. */
    id: uuid("id").defaultRandom().primaryKey(),
    /** Organization the subscription bills. */
    organizationId: uuid("organization_id").notNull(),
    /**
     * Stripe event id of the webhook delivery that recorded the snapshot;
     * null when the event carried none.
     */
    providerEventId: text("provider_event_id"),
    /** Stripe invoice id; unique, so a redelivery keeps the first snapshot. */
    invoiceId: text("invoice_id").notNull(),
    /** Stripe subscription the invoice bills. */
    subscriptionId: text("subscription_id").notNull(),
    /**
     * Stripe's `billing_reason` for the invoice, one of
     * `OrganizationBillingInvoiceReason`, such as `subscription_create` or
     * `subscription_cycle`.
     */
    billingReason: text("billing_reason")
      .$type<OrganizationBillingInvoiceReason>()
      .notNull(),
    /**
     * Seat limit of the sync tier the invoice's seat line buys; null unless
     * that line is one quantity-one Price that resolves to a known tier.
     */
    seatCount: integer("seat_count"),
    /**
     * Stripe Price of the invoice's seat line: the one non-proration line
     * billing the subscription's seat item. Null when no single such line is
     * found, and then so are the other seat-line fields.
     */
    priceId: text("price_id"),
    /** The seat line's unit amount in currency minor units, or null. */
    unitAmount: bigint("unit_amount", { mode: "number" }),
    /** Invoice currency as Stripe reports it: a lowercase ISO code (`usd`). */
    currency: text("currency").notNull(),
    /** The seat line's recurring interval, such as `month`, or null. */
    interval: text("interval"),
    /** How many `interval`s one billing period spans, or null. */
    intervalCount: integer("interval_count"),
    /** Amount paid on the invoice (`amount_paid`), in currency minor units. */
    totalAmount: bigint("total_amount", { mode: "number" }).notNull(),
    /** Start of the seat line's service period, or null. */
    periodStartsAt: timestamp("period_starts_at"),
    /** End of the seat line's service period, or null. */
    periodEndsAt: timestamp("period_ends_at"),
    /**
     * When the invoice was paid (Stripe's `paid_at`), else when the event was
     * created, else when the server processed it.
     */
    occurredAt: timestamp("occurred_at").notNull(),
    /** Server-side insertion timestamp. */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("organization_billing_invoice_events_invoice_idx").on(
      table.invoiceId,
    ),
    index("organization_billing_invoice_events_org_occurred_idx").on(
      table.organizationId,
      table.occurredAt,
    ),
  ],
);
