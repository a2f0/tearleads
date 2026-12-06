import { sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  OrganizationBillingSeatEventSourceType,
  OrganizationBillingSeatEventType,
} from "./shared";

/**
 * Durable Stripe binding and coalescing seat-sync outbox for one organization.
 *
 * Roster, binding, and plan changes write one absolute desired state here,
 * and the seat-sync worker claims the row to bring Stripe to it. Seat
 * quantities are tier seat limits: each Stripe Price is one fixed tier, sold
 * at quantity one. An in-flight capacity target is sticky across retries so
 * the same Stripe idempotency key is replayed after a crash.
 *
 * Columns:
 * - `id`: Row id.
 * - `organizationId`: Organization the row syncs; one row each.
 * - `customerId`: Stripe customer of the bound subscription.
 * - `subscriptionId` / `subscriptionItemId`: The bound Stripe subscription
 *   and the item whose Price is the plan; null until a subscription binds.
 *   Each binds at most one organization.
 * - `priceId`: Stripe Price the bound item holds. The worker claims a row
 *   only while it and both binding ids are set; a native store subscription
 *   that takes over while the binding is kept sets it to null.
 * - `desiredPaidCapacity`: The current period's licensed high-water mark:
 *   the seats Stripe should be paid for, which the worker prorates up to.
 * - `desiredRenewalQuantity`: Seats of the plan the subscription renews at,
 *   as an administrator chose it or seeded from the licensed seat count.
 *   The worker writes it to Stripe without proration, never above the
 *   capacity paid for.
 * - `appliedPaidCapacity`: Seats Stripe has been paid for in the bound
 *   period; it only rises within a period.
 * - `observedQuantity`: Seats of the tier Stripe's item held when the row
 *   was last bound, synced, or changed; null until a subscription binds.
 * - `desiredSeatPeriodKey` / `appliedSeatPeriodKey`: The period the desired
 *   state targets and the period last applied to Stripe, as `trial:<end>` or
 *   `paid:<start>:<end>` with ISO-8601 times. While they differ, a claim
 *   starts a capacity operation.
 * - `billingPeriodStartsAt` / `billingPeriodEndsAt`: The bound
 *   subscription's paid period as Stripe last reported it.
 * - `desiredRevision` / `appliedRevision`: A counter every change to the
 *   desired state increments, and the revision a sync last applied in full.
 *   They differ while work is pending.
 * - `inFlightOperationId` / `inFlightTargetCapacity`: A capacity increase
 *   the worker started: the id its Stripe idempotency key is built from, and
 *   the capacity it targets. Null when none is in flight.
 * - `nextAttemptAt`: When the row is next due for the worker. A change to the
 *   desired state makes it due at once, a clean sync a day later, a failed
 *   sync after a backoff of at most an hour, and a plan change's lease only
 *   once it has settled. Null while seat sync is paused.
 * - `attemptCount`: Consecutive failed syncs, which set the backoff; a
 *   successful sync resets it.
 * - `leaseId` / `leaseExpiresAt`: The claim holding the row and when it
 *   lapses: a worker claim's UUID, or a `plan:` id for an administrator's
 *   plan change, which the worker takes over only a settling time after it
 *   lapses.
 * - `lastError`: The last failed sync's redacted error, at most 1000
 *   characters; a successful sync clears it.
 * - `lastSyncedAt`: When a sync last completed.
 * - `lastInvoiceId`: Stripe invoice of the last renewal recorded for the
 *   bound subscription; cleared when a different subscription binds.
 * - `createdAt` / `updatedAt`: Server-side row timestamps.
 */
export const organizationBillingStripeSeats = pgTable(
  "organization_billing_stripe_seats",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    customerId: text("customer_id"),
    subscriptionId: text("subscription_id"),
    subscriptionItemId: text("subscription_item_id"),
    priceId: text("price_id"),
    desiredPaidCapacity: integer("desired_paid_capacity").default(0).notNull(),
    desiredRenewalQuantity: integer("desired_renewal_quantity")
      .default(0)
      .notNull(),
    appliedPaidCapacity: integer("applied_paid_capacity").default(0).notNull(),
    observedQuantity: integer("observed_quantity"),
    desiredSeatPeriodKey: text("desired_seat_period_key"),
    appliedSeatPeriodKey: text("applied_seat_period_key"),
    billingPeriodStartsAt: timestamp("billing_period_starts_at"),
    billingPeriodEndsAt: timestamp("billing_period_ends_at"),
    desiredRevision: integer("desired_revision").default(0).notNull(),
    appliedRevision: integer("applied_revision").default(0).notNull(),
    inFlightOperationId: text("in_flight_operation_id"),
    inFlightTargetCapacity: integer("in_flight_target_capacity"),
    nextAttemptAt: timestamp("next_attempt_at"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    leaseId: text("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    lastError: text("last_error"),
    lastSyncedAt: timestamp("last_synced_at"),
    lastInvoiceId: text("last_invoice_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("organization_billing_stripe_seats_org_idx").on(
      table.organizationId,
    ),
    uniqueIndex("organization_billing_stripe_seats_subscription_idx").on(
      table.subscriptionId,
    ),
    uniqueIndex("organization_billing_stripe_seats_item_idx").on(
      table.subscriptionItemId,
    ),
    // Only a bound row can be claimed; an unbound row stays due forever, so
    // indexing it would make every claim and probe walk unbound rows. The
    // claim and ops-health reads repeat these three terms literally.
    index("organization_billing_stripe_seats_due_idx")
      .on(table.nextAttemptAt, table.leaseExpiresAt, table.organizationId)
      .where(
        sql`${table.subscriptionId} is not null and ${table.subscriptionItemId} is not null and ${table.priceId} is not null`,
      ),
  ],
);

/**
 * Current and historical billable-seat assignments for an organization.
 *
 * A row represents one user occupying one licensed seat during one billing
 * period. Releasing a user frees that seat for reuse during the same period;
 * adding more simultaneously-active users than the licensed seat count creates
 * an accounting event that can be pushed to the billing provider.
 *
 * Columns:
 * - `id`: Assignment id.
 * - `organizationId`: Organization whose seat this is.
 * - `userId`: Member occupying the seat. A user holds at most one open
 *   assignment per organization.
 * - `billingPeriodStartsAt` / `billingPeriodEndsAt`: The organization's paid
 *   period when the seat was assigned; null when it had none, as in a trial.
 * - `assignedAt`: When the seat was assigned.
 * - `releasedAt`: When the seat was released; null while the user holds it.
 * - `assignmentSourceType` / `assignmentSourceId`: What assigned the seat:
 *   `principal_state` with the signed policy state hash that changed the
 *   roster, `provider_event` with a RevenueCat event id, or
 *   `billing_transition` with an internal id such as a trial's
 *   `trial:<organizationId>:<end>`.
 * - `releaseSourceType` / `releaseSourceId`: What released the seat, in the
 *   same form; null while it is open.
 * - `createdAt` / `updatedAt`: Server-side row timestamps.
 */
export const organizationBillingSeatAssignments = pgTable(
  "organization_billing_seat_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    billingPeriodStartsAt: timestamp("billing_period_starts_at"),
    billingPeriodEndsAt: timestamp("billing_period_ends_at"),
    assignedAt: timestamp("assigned_at").notNull(),
    releasedAt: timestamp("released_at"),
    assignmentSourceType: text("assignment_source_type")
      .$type<OrganizationBillingSeatEventSourceType>()
      .notNull(),
    assignmentSourceId: text("assignment_source_id").notNull(),
    releaseSourceType: text(
      "release_source_type",
    ).$type<OrganizationBillingSeatEventSourceType>(),
    releaseSourceId: text("release_source_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("organization_billing_seat_assignments_org_open_idx").on(
      table.organizationId,
      table.releasedAt,
    ),
    index("organization_billing_seat_assignments_org_user_idx").on(
      table.organizationId,
      table.userId,
      table.releasedAt,
    ),
    uniqueIndex("organization_billing_seat_assignments_org_user_open_uidx")
      .on(table.organizationId, table.userId)
      .where(sql`${table.releasedAt} is null`),
  ],
);

/**
 * Audit ledger for billable-seat reconciliation.
 *
 * Events are intentionally provider-neutral. They capture the seat movement and
 * current licensed count that a Stripe or RevenueCat integration can use to
 * update subscription quantity or create a prorated charge for the remaining
 * billing period.
 *
 * Columns:
 * - `id`: Event id.
 * - `organizationId`: Organization whose seats changed.
 * - `eventType`: `seat_assigned` or `seat_released` for one member's seat;
 *   `licensed_seat_count_initialized` (from zero),
 *   `licensed_seat_count_increased`, or `licensed_seat_count_decreased` for
 *   a change in licensed capacity; `licensed_seat_count_reset` when a trial
 *   expiry or revoked subscription drops it to zero.
 * - `userId`: Member whose seat was assigned or released; null for licensed
 *   capacity events.
 * - `quantityDelta`: Change in licensed seats the event made; 0 for seat
 *   assignments and releases.
 * - `licensedSeatCount`: Licensed seats after the event.
 * - `activeSeatCount`: Members reachable from the Members group when the
 *   event was recorded; 0 when a trial expiry, revocation, or subscription
 *   move released every seat.
 * - `billingPeriodStartsAt` / `billingPeriodEndsAt`: The paid period the
 *   event falls in (a trial expiry records the trial's span); null when
 *   there is none.
 * - `sourceType` / `sourceId`: What caused the event, in the same form as a
 *   seat assignment's source.
 * - `sourcePrincipalType` / `sourcePrincipalId`: The principal (`group` or
 *   `organization`) whose signed policy change or provisioning caused the
 *   event; null for other sources.
 * - `createdAt`: When the event was recorded.
 */
export const organizationBillingSeatEvents = pgTable(
  "organization_billing_seat_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    eventType: text("event_type")
      .$type<OrganizationBillingSeatEventType>()
      .notNull(),
    userId: uuid("user_id"),
    quantityDelta: integer("quantity_delta").notNull(),
    licensedSeatCount: integer("licensed_seat_count").notNull(),
    activeSeatCount: integer("active_seat_count").notNull(),
    billingPeriodStartsAt: timestamp("billing_period_starts_at"),
    billingPeriodEndsAt: timestamp("billing_period_ends_at"),
    sourceType: text("source_type")
      .$type<OrganizationBillingSeatEventSourceType>()
      .notNull(),
    sourceId: text("source_id").notNull(),
    sourcePrincipalType: text("source_principal_type"),
    sourcePrincipalId: uuid("source_principal_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("organization_billing_seat_events_org_created_idx").on(
      table.organizationId,
      table.createdAt,
    ),
    index("organization_billing_seat_events_org_source_idx").on(
      table.organizationId,
      table.sourceType,
      table.sourceId,
    ),
  ],
);
