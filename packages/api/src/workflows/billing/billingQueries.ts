import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingSeatEventSourceType,
  type OrganizationBillingStatus,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizations,
} from "@tearleads/api-shared/schema";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { OrganizationManagerError } from "../organizations/errors";
import {
  hasAppliedStripeExpiration,
  hasStripeBindingIdentity,
} from "./stripe/stripeBindingPolicy";

export const BILLING_PROVIDER_IDENTITY_COLUMNS = {
  checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
  checkoutAttemptId: organizationBilling.checkoutAttemptId,
  provider: organizationBilling.provider,
  providerCustomerId: organizationBilling.providerCustomerId,
  providerProductId: organizationBilling.providerProductId,
  providerSubscriptionId: organizationBilling.providerSubscriptionId,
  providerTransactionId: organizationBilling.providerTransactionId,
  status: organizationBilling.status,
};

export async function readOrganizationMemberGroupId(
  executor: DatabaseSession,
  organizationId: string,
): Promise<string> {
  const [organization] = await executor
    .select({ memberGroupId: organizations.memberGroupId })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!organization) {
    throw new OrganizationManagerError("Organization not found", 404);
  }
  return organization.memberGroupId;
}

/** Matches the billing row that holds a RevenueCat subscription. */
export function holdsRevenueCatSubscription(subscriptionId: string) {
  return and(
    eq(organizationBilling.provider, "revenuecat"),
    eq(organizationBilling.providerSubscriptionId, subscriptionId),
  );
}

export interface OrganizationStripeBindingRow {
  readonly priceId: string | null;
  readonly subscriptionId: string | null;
  readonly subscriptionItemId: string | null;
}

export async function loadOrganizationStripeBinding(
  executor: DatabaseSession,
  organizationId: string,
): Promise<OrganizationStripeBindingRow | undefined> {
  const { priceId, subscriptionId, subscriptionItemId } =
    organizationBillingStripeSeats;
  const rows = await executor
    .select({ priceId, subscriptionId, subscriptionItemId })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId))
    .limit(1);
  return rows[0];
}

export async function resolveNativeStripeBindingState(input: {
  readonly billingStatus: OrganizationBillingStatus;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<{
  readonly hasExpiredStripeBinding: boolean;
  readonly hasLiveStripeBinding: boolean;
}> {
  const binding = await loadOrganizationStripeBinding(
    input.executor,
    input.organizationId,
  );
  const hasExpiredStripeBinding = await hasAppliedStripeExpiration({
    billingStatus: input.billingStatus,
    binding,
    executor: input.executor,
    organizationId: input.organizationId,
  });
  return {
    hasExpiredStripeBinding,
    hasLiveStripeBinding:
      hasStripeBindingIdentity(binding) && !hasExpiredStripeBinding,
  };
}

export interface OpenOrganizationSeatAssignment {
  readonly assignedAt: Date;
  readonly billingPeriodEndsAt: Date | null;
  readonly billingPeriodStartsAt: Date | null;
  readonly id: string;
  readonly userId: string;
}

export async function listOpenOrganizationSeatAssignments(
  executor: DatabaseSession,
  organizationId: string,
): Promise<OpenOrganizationSeatAssignment[]> {
  const {
    assignedAt,
    billingPeriodEndsAt,
    billingPeriodStartsAt,
    id,
    releasedAt,
    userId,
  } = organizationBillingSeatAssignments;
  return executor
    .select({
      assignedAt,
      billingPeriodEndsAt,
      billingPeriodStartsAt,
      id,
      userId,
    })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(releasedAt),
      ),
    )
    .orderBy(asc(assignedAt), asc(userId));
}

export async function markSeatAssignmentsReleased(input: {
  readonly assignmentIds: readonly string[];
  readonly executor: DatabaseSession;
  readonly releasedAt: Date;
  readonly sourceId: string;
  readonly sourceType: OrganizationBillingSeatEventSourceType;
  readonly updatedAt: Date;
}): Promise<void> {
  if (input.assignmentIds.length === 0) {
    return;
  }
  await input.executor
    .update(organizationBillingSeatAssignments)
    .set({
      releasedAt: input.releasedAt,
      releaseSourceId: input.sourceId,
      releaseSourceType: input.sourceType,
      updatedAt: input.updatedAt,
    })
    .where(inArray(organizationBillingSeatAssignments.id, input.assignmentIds));
}

export async function releaseZeroCapacityOrganizationSeats(input: {
  readonly createdAt?: Date;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly periodOverride?: {
    readonly endsAt: Date | null;
    readonly startsAt: Date | null;
  };
  readonly releasedAt: Date;
  readonly resetEvent?: {
    readonly billingPeriodEndsAt: Date | null;
    readonly billingPeriodStartsAt: Date | null;
    readonly quantityDelta: number;
  };
  readonly sourceId: string;
  readonly sourceType: OrganizationBillingSeatEventSourceType;
  readonly updatedAt: Date;
}): Promise<void> {
  const assignments = await listOpenOrganizationSeatAssignments(
    input.executor,
    input.organizationId,
  );
  await markSeatAssignmentsReleased({
    assignmentIds: assignments.map((assignment) => assignment.id),
    executor: input.executor,
    releasedAt: input.releasedAt,
    sourceId: input.sourceId,
    sourceType: input.sourceType,
    updatedAt: input.updatedAt,
  });
  const createdAtField = input.createdAt ? { createdAt: input.createdAt } : {};
  const events: Array<typeof organizationBillingSeatEvents.$inferInsert> = [];
  if (input.resetEvent) {
    events.push({
      activeSeatCount: 0,
      billingPeriodEndsAt: input.resetEvent.billingPeriodEndsAt,
      billingPeriodStartsAt: input.resetEvent.billingPeriodStartsAt,
      ...createdAtField,
      eventType: "licensed_seat_count_reset",
      licensedSeatCount: 0,
      organizationId: input.organizationId,
      quantityDelta: input.resetEvent.quantityDelta,
      sourceId: input.sourceId,
      sourceType: input.sourceType,
    });
  }
  for (const assignment of assignments) {
    events.push({
      activeSeatCount: 0,
      billingPeriodEndsAt: input.periodOverride
        ? input.periodOverride.endsAt
        : assignment.billingPeriodEndsAt,
      billingPeriodStartsAt: input.periodOverride
        ? input.periodOverride.startsAt
        : assignment.billingPeriodStartsAt,
      ...createdAtField,
      eventType: "seat_released",
      licensedSeatCount: 0,
      organizationId: input.organizationId,
      quantityDelta: 0,
      sourceId: input.sourceId,
      sourceType: input.sourceType,
      userId: assignment.userId,
    });
  }
  if (events.length > 0) {
    await input.executor.insert(organizationBillingSeatEvents).values(events);
  }
}
