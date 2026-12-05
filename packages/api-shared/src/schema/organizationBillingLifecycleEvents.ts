import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type OrganizationBillingLifecycleEventType =
  | "free_trial_initialized"
  | "free_trial_expired";

/**
 * Immutable snapshots of billing transitions owned by Tearleads itself.
 *
 * Provider lifecycle events remain in their provider audit ledgers. This table
 * records product lifecycle that has no payment-provider event, currently the
 * inception and expiration of an organization's free trial. The seat fields
 * capture the licensed-capacity effect at that instant; the period fields keep
 * the original trial interval available after current billing state changes.
 */
export const organizationBillingLifecycleEvents = pgTable(
  "organization_billing_lifecycle_events",
  {
    /** Row id. */
    id: uuid("id").defaultRandom().primaryKey(),
    /** Organization whose free trial changed. */
    organizationId: uuid("organization_id").notNull(),
    /** `free_trial_initialized` or `free_trial_expired`. */
    eventType: text("event_type")
      .$type<OrganizationBillingLifecycleEventType>()
      .notNull(),
    /**
     * The trial's identity, `trial:<organizationId>:<end>` with an ISO-8601
     * end, shared by its two events and the seat events they caused. Unique
     * per organization and event type, so a retried transition records once.
     */
    sourceId: text("source_id").notNull(),
    /**
     * Licensed seats after the transition: the trial's capacity when it
     * starts, 0 when it expires.
     */
    licensedSeatCount: integer("licensed_seat_count").notNull(),
    /** Change in licensed seats the transition made. */
    quantityDelta: integer("quantity_delta").notNull(),
    /**
     * Members reachable from the Members group when the trial started, as
     * its seat initialization counted them; 0 when it expires.
     */
    activeSeatCount: integer("active_seat_count").notNull(),
    /** When the trial started. */
    periodStartsAt: timestamp("period_starts_at").notNull(),
    /** When the trial was scheduled to end. */
    periodEndsAt: timestamp("period_ends_at").notNull(),
    /**
     * When the transition took effect: the trial's start, or for an expiry
     * its scheduled end, however late the expiry sweep ran.
     */
    occurredAt: timestamp("occurred_at").notNull(),
    /**
     * When the row was written: the trial's start, or the time the expiry
     * sweep ran.
     */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("organization_billing_lifecycle_events_source_idx").on(
      table.organizationId,
      table.eventType,
      table.sourceId,
    ),
    index("organization_billing_lifecycle_events_org_occurred_idx").on(
      table.organizationId,
      table.occurredAt,
    ),
  ],
);
