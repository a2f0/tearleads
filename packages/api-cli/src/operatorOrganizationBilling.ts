import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  LAPSED_BILLING_PURGE_GRACE_MS,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizationSeatPeriodKey,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";

/** Billing states `assertBillingDesignatable` admits. */
const DESIGNATABLE_STATUSES = ["disabled", "local"] as const;

/**
 * How long after a checkout attempt starts Stripe may still settle it. An
 * inline attempt expires locally after 22 hours, but Stripe keeps its
 * subscription payable for 23, and the webhook can arrive later still.
 */
const CHECKOUT_SETTLEMENT_WINDOW_MS = 24 * 60 * 60 * 1000;

interface CheckoutAttempt {
  readonly checkoutAttemptExpiresAt: Date | null;
  readonly checkoutAttemptId: string | null;
  readonly checkoutAttemptStartedAt: Date | null;
}

/**
 * Whether a checkout could still be paid. An attempt with no expiry is still
 * settling, as checkout treats it, and one that expired locally may still be
 * paid at Stripe until the settlement window closes.
 */
function checkoutMaySettle(attempt: CheckoutAttempt, now: Date): boolean {
  if (
    attempt.checkoutAttemptExpiresAt !== null &&
    attempt.checkoutAttemptExpiresAt > now
  ) {
    return true;
  }
  if (attempt.checkoutAttemptId === null) {
    return false;
  }
  return (
    attempt.checkoutAttemptExpiresAt === null ||
    attempt.checkoutAttemptStartedAt === null ||
    now.getTime() - attempt.checkoutAttemptStartedAt.getTime() <
      CHECKOUT_SETTLEMENT_WINDOW_MS
  );
}

/**
 * Refuses an organization funded by a payment provider, bound to a Stripe
 * subscription, or with a checkout that could still be paid: any of them
 * could replace the entitlement designation grants with one that lapses.
 */
async function assertNotProviderFunded(
  executor: DatabaseSession,
  organizationId: string,
  billing: CheckoutAttempt & {
    readonly entitlementId: string | null;
    readonly provider: string | null;
    readonly providerCustomerId: string | null;
    readonly providerProductId: string | null;
    readonly providerSubscriptionId: string | null;
    readonly providerTransactionId: string | null;
  },
  now: Date,
): Promise<void> {
  const [stripeSubscription] = await executor
    .select({ id: organizationBillingStripeSeats.id })
    .from(organizationBillingStripeSeats)
    .where(
      and(
        eq(organizationBillingStripeSeats.organizationId, organizationId),
        or(
          isNotNull(organizationBillingStripeSeats.subscriptionId),
          isNotNull(organizationBillingStripeSeats.subscriptionItemId),
        ),
      ),
    )
    .limit(1);
  const providerIdentity = [
    billing.entitlementId,
    billing.provider,
    billing.providerCustomerId,
    billing.providerProductId,
    billing.providerSubscriptionId,
    billing.providerTransactionId,
  ];
  if (
    providerIdentity.some((value) => value !== null) ||
    stripeSubscription !== undefined ||
    checkoutMaySettle(billing, now)
  ) {
    throw new Error(
      `Organization ${organizationId} has a payment provider subscription or checkout; cancel it before designating the organization`,
    );
  }
}

/**
 * Refuses an organization whose billing cannot become the operator
 * entitlement: one with no billing row, one being purged, purged, or past its
 * purge date, one funded by a payment provider or with a checkout in flight
 * (a subscription could lapse and take root with it), and one holding sync
 * seats from a trial (designation starts the seat ledger afresh). Locks the
 * billing row first, so the purge job cannot claim the organization between
 * this check and the designation's commit; the caller has already locked the
 * organization's read-model head, the order group commits take them in.
 */
export async function assertBillingDesignatable(
  executor: DatabaseSession,
  organizationId: string,
  now: Date,
): Promise<void> {
  const [billing] = await executor
    .select({
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
      checkoutAttemptStartedAt: organizationBilling.checkoutAttemptStartedAt,
      entitlementId: organizationBilling.entitlementId,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      providerTransactionId: organizationBilling.providerTransactionId,
      purgeAfter: organizationBilling.purgeAfter,
      seatCount: organizationBilling.seatCount,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .for("update");
  if (!billing) {
    throw new Error(`Organization ${organizationId} has no billing row`);
  }
  if (billing.status === "deleting" || billing.status === "purged") {
    throw new Error(
      `Organization ${organizationId} is ${billing.status}; designate a live organization`,
    );
  }
  if (
    billing.status === "disabled" &&
    billing.purgeAfter !== null &&
    billing.purgeAfter <= now
  ) {
    throw new Error(
      `Organization ${organizationId} is past its purge date; designate a live organization`,
    );
  }
  await assertNotProviderFunded(executor, organizationId, billing, now);
  const [openSeat] = await executor
    .select({ id: organizationBillingSeatAssignments.id })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    )
    .limit(1);
  if (
    billing.status === "trialing" ||
    billing.seatCount > 0 ||
    openSeat !== undefined
  ) {
    throw new Error(
      `Organization ${organizationId} has a trial or sync seats; designate an organization that has not started a trial`,
    );
  }
  if (!(DESIGNATABLE_STATUSES as readonly string[]).includes(billing.status)) {
    throw new Error(
      `Organization ${organizationId} is ${billing.status}; designate an organization that has not been funded`,
    );
  }
}

/**
 * An entitlement that never lapses: `active` with no paid period, provider,
 * or trial. Checkout, trials, and native purchases all refuse an active
 * organization, so nothing but another designation moves it. Every current
 * member gets a sync seat now, recorded in the seat ledger as reconciliation
 * records one; from then on each Members commit licenses a seat per member
 * (`requiredLicensedSeatCount`). The organization held no seats before (see
 * `assertBillingDesignatable`), so nothing is released.
 */
export async function grantOperatorEntitlement(
  executor: DatabaseSession,
  input: {
    readonly memberIds: readonly string[];
    readonly now: Date;
    readonly organizationId: string;
    readonly sourceId: string;
  },
): Promise<void> {
  const { memberIds, now, organizationId, sourceId } = input;
  const period = {
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    status: "active" as const,
    trialEndsAt: null,
  };
  const granted = await executor
    .update(organizationBilling)
    .set({
      ...period,
      checkoutAttemptExpiresAt: null,
      checkoutAttemptId: null,
      checkoutAttemptMode: null,
      checkoutAttemptSeatQuantity: null,
      checkoutAttemptStartedAt: null,
      checkoutAttemptUserId: null,
      disabledAt: null,
      purgeAfter: null,
      purgeLeaseId: null,
      purgeStartedAt: null,
      seatCount: memberIds.length,
      seatPeriodKey: organizationSeatPeriodKey(period),
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(organizationBilling.organizationId, organizationId),
        inArray(organizationBilling.status, [...DESIGNATABLE_STATUSES]),
      ),
    )
    .returning({ organizationId: organizationBilling.organizationId });
  if (granted.length === 0) {
    throw new Error(
      `Organization ${organizationId} changed billing state during designation`,
    );
  }
  if (memberIds.length === 0) {
    return;
  }
  await executor.insert(organizationBillingSeatAssignments).values(
    memberIds.map((userId) => ({
      assignedAt: now,
      assignmentSourceId: sourceId,
      assignmentSourceType: "billing_transition" as const,
      billingPeriodEndsAt: null,
      billingPeriodStartsAt: null,
      organizationId,
      userId,
    })),
  );
  const seatEvent = {
    activeSeatCount: memberIds.length,
    billingPeriodEndsAt: null,
    billingPeriodStartsAt: null,
    createdAt: now,
    licensedSeatCount: memberIds.length,
    organizationId,
    sourceId,
    sourceType: "billing_transition" as const,
  };
  await executor.insert(organizationBillingSeatEvents).values([
    {
      ...seatEvent,
      eventType: "licensed_seat_count_initialized",
      quantityDelta: memberIds.length,
    },
    ...memberIds.map((userId) => ({
      ...seatEvent,
      eventType: "seat_assigned" as const,
      quantityDelta: 0,
      userId,
    })),
  ]);
}

/** Releases every open seat of the organization, as `sourceId` does. */
async function releaseOpenSeats(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly organizationId: string;
    readonly sourceId: string;
  },
) {
  const { now, organizationId, sourceId } = input;
  const openAssignments = await executor
    .select({
      billingPeriodEndsAt:
        organizationBillingSeatAssignments.billingPeriodEndsAt,
      billingPeriodStartsAt:
        organizationBillingSeatAssignments.billingPeriodStartsAt,
      id: organizationBillingSeatAssignments.id,
      userId: organizationBillingSeatAssignments.userId,
    })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  if (openAssignments.length > 0) {
    await executor
      .update(organizationBillingSeatAssignments)
      .set({
        releasedAt: now,
        releaseSourceId: sourceId,
        releaseSourceType: "billing_transition",
        updatedAt: now,
      })
      .where(
        inArray(
          organizationBillingSeatAssignments.id,
          openAssignments.map((assignment) => assignment.id),
        ),
      );
  }
  return openAssignments;
}

/**
 * Ends a replaced operator organization's entitlement as a revoked
 * subscription ends: `disabled` from now, purged after the usual grace unless
 * its administrators subscribe, with its licensed seats reset and every open
 * seat released in the seat ledger. `sourceId` names the designation. Only
 * the entitlement designation granted is ended: an organization already being
 * deleted keeps its state.
 */
export async function lapseReplacedOperatorOrganization(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly organizationId: string;
    readonly sourceId: string;
  },
): Promise<void> {
  const { now, organizationId, sourceId } = input;
  const [prior] = await executor
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      seatCount: organizationBilling.seatCount,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .for("update");
  if (prior?.status !== "active") {
    return;
  }
  await executor
    .update(organizationBilling)
    .set({
      disabledAt: now,
      purgeAfter: new Date(now.getTime() + LAPSED_BILLING_PURGE_GRACE_MS),
      seatCount: 0,
      seatPeriodKey: null,
      status: "disabled",
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
      updatedAt: now,
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  const openAssignments = await releaseOpenSeats(executor, input);
  const seatEvent = {
    activeSeatCount: 0,
    createdAt: now,
    licensedSeatCount: 0,
    organizationId,
    sourceId,
    sourceType: "billing_transition" as const,
  };
  const priorSeatCount = prior.seatCount;
  const events: Array<typeof organizationBillingSeatEvents.$inferInsert> = [
    ...(priorSeatCount > 0
      ? [
          {
            ...seatEvent,
            billingPeriodEndsAt: prior.currentPeriodEndsAt,
            billingPeriodStartsAt: prior.currentPeriodStartsAt,
            eventType: "licensed_seat_count_reset" as const,
            quantityDelta: -priorSeatCount,
          },
        ]
      : []),
    ...openAssignments.map((assignment) => ({
      ...seatEvent,
      billingPeriodEndsAt: assignment.billingPeriodEndsAt,
      billingPeriodStartsAt: assignment.billingPeriodStartsAt,
      eventType: "seat_released" as const,
      quantityDelta: 0,
      userId: assignment.userId,
    })),
  ];
  if (events.length > 0) {
    await executor.insert(organizationBillingSeatEvents).values(events);
  }
}
