import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  OrganizationBillingProvider,
  OrganizationBillingSeatEventSourceType,
  OrganizationBillingSeatEventType,
  OrganizationBillingStatus,
  OrganizationRosterStatus,
} from "./shared";

/**
 * Organization catalog rows.
 *
 * Organizations define the top-level ownership boundary for containers,
 * documents, manifests, and keying state. Registration creates a personal
 * organization; the signed principal-state tables carry the
 * organization's access policy and recipient key history.
 *
 * Columns:
 * - `id`: Stable organization id. Container and access-manifest rows copy this
 *   id as their organization boundary.
 * - `adminGroupId`: Reserved organization-scoped group whose reachable members
 *   have organization-admin authority.
 * - `memberGroupId`: Reserved organization-scoped group whose reachable
 *   members belong to the organization.
 * - `rootContainerId`: The organization's root container, fixed at
 *   provisioning. Built-in container grants are derived from it and the two
 *   reserved groups: Admins at admin on the root, and Admins at admin plus
 *   Members at read on the derived metadata slot. They cannot be revoked or
 *   change access level, though rotation may rewrap them at the same level.
 * - `profileDocumentId`: Optional encrypted document containing org-scoped
 *   profile fields such as customizable display name.
 * - `provisioning*`: User-bound exact-request replay for ordinary creates.
 *   Stored atomically with genesis; registration and replacements use their
 *   own provisioning protocols. Prechange databases are reset, not backfilled.
 * - `createdAt`: Server-side insertion timestamp.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adminGroupId: uuid("admin_group_id").notNull(),
    memberGroupId: uuid("member_group_id").notNull(),
    rootContainerId: uuid("root_container_id").notNull(),
    profileDocumentId: uuid("profile_document_id"),
    provisioningUserId: uuid("provisioning_user_id"),
    provisioningRequestSha256: text("provisioning_request_sha256"),
    provisioningResponse: jsonb("provisioning_response").$type<
      Record<string, unknown>
    >(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("organizations_profile_document_idx").on(table.profileDocumentId),
    index("organizations_admin_group_idx").on(table.adminGroupId),
  ],
);

/**
 * Organization roster lifecycle and encrypted profile binding rows.
 *
 * This table is product state, not access authority. Signed groups and
 * container grants decide access. Roster rows let org-manager keep showing
 * disabled/departed accounts and bind private profile fields to encrypted Loro
 * documents without exposing names, email addresses, titles, or notes to the
 * server.
 *
 * Columns:
 * - `organizationId`: Organization that owns the roster entry.
 * - `userId`: Global user identity represented by this roster entry.
 * - `status`: Lifecycle state. Disabled users may remain visible in the
 *   directory even after they are removed from access groups.
 * - `profileDocumentId`: Optional encrypted document containing org-scoped
 *   profile/contact fields such as first name, last name, email, and title.
 * - `joinedAt`: When the user first became visible in this organization
 *   roster.
 * - `disabledAt` / `disabledByUserId`: Deactivation audit metadata.
 * - `syncPausedAt`: When the member paused this organization's content
 *   syncing to their devices, or null while it syncs. Only the member sets it;
 *   deactivation clears it. It never affects access.
 * - `leaveRequest`: The member's pending signed request to leave, as JSON, or
 *   null. Only the member files or withdraws it; deactivation clears it.
 *   Administrators verify its signature before acting on it.
 * - `twoFactorRequired`: An administrator requires this member to sign in
 *   with two-factor authentication. Enforced only while `status` is `active`;
 *   the flag survives disable and re-activation, and re-activating a required
 *   member revokes their unverified sessions. While active and set, the
 *   organization's server routes refuse sessions that did not pass a second
 *   factor. It is a server gate, not access authority: keys already wrapped
 *   to the member stay usable on their devices.
 * - `createdAt` / `updatedAt`: Server-side row timestamps.
 */
export const organizationRosterEntries = pgTable(
  "organization_roster_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    status: text("status")
      .$type<OrganizationRosterStatus>()
      .default("active")
      .notNull(),
    profileDocumentId: uuid("profile_document_id"),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
    disabledAt: timestamp("disabled_at"),
    disabledByUserId: uuid("disabled_by_user_id"),
    syncPausedAt: timestamp("sync_paused_at"),
    leaveRequest: text("leave_request"),
    twoFactorRequired: boolean("two_factor_required").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    // Sign-in reads a user's requiring organizations; only required rows are
    // indexed, so the index stays as small as the set of such members.
    index("organization_roster_entries_two_factor_user_idx")
      .on(table.userId)
      .where(sql`${table.twoFactorRequired}`),
    uniqueIndex("organization_roster_entries_org_user_idx").on(
      table.organizationId,
      table.userId,
    ),
    index("organization_roster_entries_org_status_idx").on(
      table.organizationId,
      table.status,
    ),
    index("organization_roster_entries_profile_document_idx").on(
      table.profileDocumentId,
    ),
  ],
);

/**
 * How long a lapsed organization keeps its synced data before the purge job
 * may delete it: `purgeAfter` is the lapse time plus this grace.
 */
export const LAPSED_BILLING_PURGE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `seatPeriodKey`: the stable identity of the trial or paid interval that
 * `seatCount` licenses, so seat assignments rotate when the interval changes.
 */
export function organizationSeatPeriodKey(input: {
  readonly currentPeriodEndsAt: Date | null;
  readonly currentPeriodStartsAt: Date | null;
  readonly status: OrganizationBillingStatus;
  readonly trialEndsAt: Date | null;
}): string {
  if (input.status === "trialing") {
    return `trial:${input.trialEndsAt?.toISOString() ?? "open"}`;
  }
  return (
    `paid:${input.currentPeriodStartsAt?.toISOString() ?? "open"}:` +
    (input.currentPeriodEndsAt?.toISOString() ?? "open")
  );
}

/**
 * Per-organization sync billing state.
 *
 * Sync is the single paid feature: an organization's containers, documents, and
 * blobs sync to the server only while its billing can sync. The product is free
 * to use fully locally, so every organization owns exactly one billing row and it
 * starts `local` (on-device only, no server sync). Enabling sync starts a trial,
 * and a paid subscription keeps it active. This is uniform for every organization
 * — the personal organization created at registration is just an organization
 * that has not started a subscription.
 *
 * Access authority is unchanged: signed groups and container grants still decide
 * who can touch what. This row only decides whether the owning organization may
 * sync at all.
 *
 * Columns:
 * - `organizationId`: Organization this billing row belongs to (one per org).
 * - `status`: Sync-billing lifecycle. `local` (free, on-device only), `trialing`
 *   and `active` can sync; `disabled`, `deleting`, `purged` cannot.
 * - `trialEndsAt`: When the free trial ends. Null unless `status` is `trialing`.
 * - `trialExpiry*`: Durable retry state for the out-of-process trial-expiry
 *   sweep. A failed row backs off so it cannot starve later due trials.
 * - `provider`: Payment provider backing an `active` subscription (RevenueCat).
 *   Null while `local`/`trialing`.
 * - `providerCustomerId`: Provider-side customer id (RevenueCat App User ID) that
 *   purchased the subscription.
 * - `providerSubscriptionId`: Provider-side stable subscription/original
 *   transaction id, when the provider reports one.
 * - `providerProductId` / `providerTransactionId`: Latest provider product and
 *   transaction ids applied to this billing row.
 * - `entitlementId`: Provider entitlement granting sync for this organization.
 * - `currentPeriodStartsAt`: Start of the paid period reported by the provider.
 * - `currentPeriodEndsAt`: End of the paid period reported by the provider; sync
 *   lapses if it passes without renewal.
 * - `seatCount`: Licensed seats for the current paid billing period. Seat
 *   switches are reconciled by `organization_billing_seat_assignments`.
 * - `seatPeriodKey`: Explicit identity of the trial/paid period represented by
 *   `seatCount`. This cannot be inferred from open assignments because an
 *   organization can legitimately have none at period rollover.
 * - `checkoutAttempt*`: Durable, organization-scoped ownership of an unpaid
 *   Stripe checkout. Inline and hosted checkout share this guard so they
 *   cannot race into two subscriptions. The captured seat quantity remains
 *   fixed for an idempotent retry and the token rotates after expiry.
 * - `disabledAt` / `purgeAfter`: Set when sync lapses. The purge job may delete
 *   the organization's remote sync data after `purgeAfter`.
 * - `purgeStartedAt` / `purgeLeaseId` / `purgedAt`: Purge job progress and
 *   fencing markers.
 * - `replacementOrganizationId` / `replacementProvisioningResponse`: Durable
 *   old-to-new personal-organization handoff. These make a lost provisioning
 *   response retryable after the user's default pointer has moved.
 * - `nativeRestore*`: Durable native-subscription restore intent. The server
 *   stores a request commitment and provisioning response for idempotent client
 *   replay, and records when the fresh destination has been claimed.
 * - `createdAt` / `updatedAt`: Server-side row timestamps.
 */
export const organizationBilling = pgTable(
  "organization_billing",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    status: text("status")
      .$type<OrganizationBillingStatus>()
      .default("local")
      .notNull(),
    trialEndsAt: timestamp("trial_ends_at"),
    trialExpiryNextAttemptAt: timestamp("trial_expiry_next_attempt_at"),
    trialExpiryAttemptCount: integer("trial_expiry_attempt_count")
      .default(0)
      .notNull(),
    trialExpiryLastError: text("trial_expiry_last_error"),
    provider: text("provider").$type<OrganizationBillingProvider>(),
    providerCustomerId: text("provider_customer_id"),
    providerSubscriptionId: text("provider_subscription_id"),
    providerProductId: text("provider_product_id"),
    providerTransactionId: text("provider_transaction_id"),
    entitlementId: text("entitlement_id"),
    currentPeriodStartsAt: timestamp("current_period_starts_at"),
    currentPeriodEndsAt: timestamp("current_period_ends_at"),
    seatCount: integer("seat_count").default(0).notNull(),
    seatPeriodKey: text("seat_period_key"),
    checkoutAttemptId: text("checkout_attempt_id"),
    checkoutAttemptMode: text("checkout_attempt_mode").$type<
      "inline" | "hosted"
    >(),
    checkoutAttemptUserId: uuid("checkout_attempt_user_id"),
    checkoutAttemptSeatQuantity: integer("checkout_attempt_seat_quantity"),
    checkoutAttemptStartedAt: timestamp("checkout_attempt_started_at"),
    checkoutAttemptExpiresAt: timestamp("checkout_attempt_expires_at"),
    disabledAt: timestamp("disabled_at"),
    purgeAfter: timestamp("purge_after"),
    purgeStartedAt: timestamp("purge_started_at"),
    purgeLeaseId: uuid("purge_lease_id"),
    purgedAt: timestamp("purged_at"),
    replacementOrganizationId: uuid("replacement_organization_id"),
    replacementProvisioningResponse: jsonb(
      "replacement_provisioning_response",
    ).$type<Record<string, unknown>>(),
    nativeRestoreUserId: uuid("native_restore_user_id"),
    nativeRestoreClaimedAt: timestamp("native_restore_claimed_at"),
    nativeRestoreProvisioningResponse: jsonb(
      "native_restore_provisioning_response",
    ).$type<Record<string, unknown>>(),
    nativeRestoreProvisioningRequestSha256: text(
      "native_restore_provisioning_request_sha256",
    ),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("organization_billing_org_idx").on(table.organizationId),
    index("organization_billing_trial_expiry_idx").on(
      table.status,
      table.trialEndsAt,
      table.trialExpiryNextAttemptAt,
      table.organizationId,
    ),
    index("organization_billing_purge_candidates_idx").on(
      table.status,
      table.purgeAfter,
      table.purgeStartedAt,
      table.organizationId,
    ),
    // Greenfield invariant: one store subscription funds one organization.
    // Prelaunch databases with conflicting fixtures are reset, not backfilled.
    uniqueIndex("organization_billing_provider_subscription_idx").on(
      table.providerSubscriptionId,
    ),
    index("organization_billing_provider_customer_idx").on(
      table.provider,
      table.providerCustomerId,
    ),
  ],
);

/**
 * Durable Stripe binding and coalescing seat-sync outbox for one organization.
 *
 * `desiredPaidCapacity` is the current period's licensed high-water mark;
 * `desiredRenewalQuantity` is the active roster quantity Stripe should carry
 * into the next invoice. An in-flight capacity target is sticky across retries
 * so the same Stripe idempotency key is replayed after a crash.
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
