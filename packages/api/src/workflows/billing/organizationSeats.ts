import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingSeatEventSourceType,
  type OrganizationBillingSeatEventType,
  type OrganizationBillingStatus,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizations,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  organizationCanSync,
  organizationSeatPeriodKey,
} from "../../billing/organizationBilling";
import { listUsersReachableFromCurrentGroup } from "../organizations/principalReachability";
import {
  listOpenOrganizationSeatAssignments,
  markSeatAssignmentsReleased,
  type OpenOrganizationSeatAssignment,
} from "./billingQueries";
import {
  licensedSeatCountChangeEventType,
  operatorOrganizationSql,
  requiredLicensedSeatCount,
} from "./organizationSeatCapacity";
import { prioritizeSeatUserIds } from "./organizationSeatPriority";
import { reconcileOrganizationStripeSeatState } from "./organizationStripeSeatReconciliation";
import { hasActiveStripeBinding } from "./stripe/stripeBindingPolicy";

type SeatAssignmentInsert =
  typeof organizationBillingSeatAssignments.$inferInsert;
type SeatEventInsert = typeof organizationBillingSeatEvents.$inferInsert;

interface BillingSeatSource {
  readonly sourceType: OrganizationBillingSeatEventSourceType;
  readonly sourceId: string;
  readonly sourcePrincipalId?: string | null;
  readonly sourcePrincipalType?: "group" | "organization" | null;
}

interface BillingSeatState {
  readonly adminGroupId: string;
  readonly hasStripeSubscription: boolean;
  readonly isOperator: boolean;
  readonly organizationId: string;
  readonly memberGroupId: string;
  readonly status: OrganizationBillingStatus;
  readonly trialEndsAt: Date | null;
  readonly currentPeriodStartsAt: Date | null;
  readonly currentPeriodEndsAt: Date | null;
  readonly providerProductId: string | null;
  readonly seatCount: number;
  readonly seatPeriodKey: string | null;
}

interface SeatReconciliationContext {
  readonly activeSeatCount: number;
  readonly billing: BillingSeatState;
  readonly events: SeatEventInsert[];
  readonly executor: DatabaseSession;
  readonly licensedSeatCount: number;
  readonly now: Date;
  readonly source: BillingSeatSource;
}

function buildSeatEvent(
  ctx: Pick<
    SeatReconciliationContext,
    "activeSeatCount" | "billing" | "licensedSeatCount" | "source"
  >,
  eventType: OrganizationBillingSeatEventType,
  quantityDelta: number,
  userId: string | null = null,
): SeatEventInsert {
  return {
    activeSeatCount: ctx.activeSeatCount,
    billingPeriodEndsAt: ctx.billing.currentPeriodEndsAt,
    billingPeriodStartsAt: ctx.billing.currentPeriodStartsAt,
    eventType,
    licensedSeatCount: ctx.licensedSeatCount,
    organizationId: ctx.billing.organizationId,
    quantityDelta,
    sourceId: ctx.source.sourceId,
    sourcePrincipalId: ctx.source.sourcePrincipalId ?? null,
    sourcePrincipalType: ctx.source.sourcePrincipalType ?? null,
    sourceType: ctx.source.sourceType,
    userId,
  };
}

function appendUserSeatEvents(
  ctx: SeatReconciliationContext,
  eventType: "seat_assigned" | "seat_released",
  userIds: readonly string[],
): void {
  for (const userId of userIds) {
    ctx.events.push(buildSeatEvent(ctx, eventType, 0, userId));
  }
}

async function loadBillingSeatState(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<BillingSeatState | null> {
  const query = input.executor
    .select({
      stripeSubscriptionId: organizationBillingStripeSeats.subscriptionId,
      stripeSubscriptionItemId:
        organizationBillingStripeSeats.subscriptionItemId,
      stripePriceId: organizationBillingStripeSeats.priceId,
      adminGroupId: organizations.adminGroupId,
      isOperator: operatorOrganizationSql(organizationBilling.organizationId),
      organizationId: organizationBilling.organizationId,
      memberGroupId: organizations.memberGroupId,
      status: organizationBilling.status,
      trialEndsAt: organizationBilling.trialEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      providerProductId: organizationBilling.providerProductId,
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
    })
    .from(organizationBilling)
    .innerJoin(
      organizations,
      eq(organizations.id, organizationBilling.organizationId),
    )
    .leftJoin(
      // The schema's unique organization-id index makes this a zero-or-one
      // join, so locking only the billing row cannot duplicate seat state.
      organizationBillingStripeSeats,
      eq(
        organizationBillingStripeSeats.organizationId,
        organizationBilling.organizationId,
      ),
    )
    .where(eq(organizationBilling.organizationId, input.organizationId))
    .limit(1);

  const [row] = await query.for("update", { of: organizationBilling });
  return row
    ? {
        ...row,
        hasStripeSubscription: hasActiveStripeBinding({
          priceId: row.stripePriceId,
          subscriptionId: row.stripeSubscriptionId,
          subscriptionItemId: row.stripeSubscriptionItemId,
        }),
      }
    : null;
}

async function insertSeatEvents(
  executor: DatabaseSession,
  events: SeatEventInsert[],
): Promise<void> {
  if (events.length === 0) {
    return;
  }
  await executor.insert(organizationBillingSeatEvents).values(events);
}

async function releaseAssignments(
  ctx: SeatReconciliationContext,
  assignments: readonly OpenOrganizationSeatAssignment[],
): Promise<void> {
  if (assignments.length === 0) {
    return;
  }
  await markSeatAssignmentsReleased({
    assignmentIds: assignments.map((assignment) => assignment.id),
    executor: ctx.executor,
    releasedAt: ctx.now,
    sourceId: ctx.source.sourceId,
    sourceType: ctx.source.sourceType,
    updatedAt: ctx.now,
  });
  appendUserSeatEvents(
    ctx,
    "seat_released",
    assignments.map((assignment) => assignment.userId),
  );
}

async function assignSeats(
  ctx: SeatReconciliationContext,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) {
    return;
  }

  const assignments: SeatAssignmentInsert[] = userIds.map((userId) => ({
    assignedAt: ctx.now,
    assignmentSourceId: ctx.source.sourceId,
    assignmentSourceType: ctx.source.sourceType,
    billingPeriodEndsAt: ctx.billing.currentPeriodEndsAt,
    billingPeriodStartsAt: ctx.billing.currentPeriodStartsAt,
    organizationId: ctx.billing.organizationId,
    userId,
  }));
  await ctx.executor
    .insert(organizationBillingSeatAssignments)
    .values(assignments);
  appendUserSeatEvents(ctx, "seat_assigned", userIds);
}

async function updateLicensedSeatCount(
  ctx: SeatReconciliationContext,
  eventType: OrganizationBillingSeatEventType,
): Promise<void> {
  if (ctx.licensedSeatCount === ctx.billing.seatCount) {
    return;
  }

  await ctx.executor
    .update(organizationBilling)
    .set({ seatCount: ctx.licensedSeatCount, updatedAt: ctx.now })
    .where(eq(organizationBilling.organizationId, ctx.billing.organizationId));

  ctx.events.push(
    buildSeatEvent(
      ctx,
      eventType,
      ctx.licensedSeatCount - ctx.billing.seatCount,
    ),
  );
}

async function rotateOpenAssignmentsToBillingPeriod(input: {
  readonly activeAdminUserIds: readonly string[];
  readonly activeUserIds: readonly string[];
  readonly ctx: SeatReconciliationContext;
  readonly openAssignments: readonly OpenOrganizationSeatAssignment[];
  readonly periodChanged: boolean;
}): Promise<{
  readonly currentAssignments: readonly OpenOrganizationSeatAssignment[];
  readonly preferredUserIds: readonly string[];
}> {
  const activeUserIdSet = new Set(input.activeUserIds);
  if (!input.periodChanged) {
    return {
      currentAssignments: input.openAssignments,
      preferredUserIds: prioritizeSeatUserIds(input),
    };
  }

  const previouslyAssignedActiveUserIds = input.openAssignments
    .filter((assignment) => activeUserIdSet.has(assignment.userId))
    .map((assignment) => assignment.userId);
  await releaseAssignments(input.ctx, input.openAssignments);

  return {
    currentAssignments: [],
    preferredUserIds: prioritizeSeatUserIds({
      ...input,
      previouslyAssignedUserIds: previouslyAssignedActiveUserIds,
    }),
  };
}

async function reconcileSeatAssignments(input: {
  readonly activeUserIds: readonly string[];
  readonly ctx: SeatReconciliationContext;
  readonly currentAssignments: readonly OpenOrganizationSeatAssignment[];
  readonly preferredUserIds: readonly string[];
}): Promise<void> {
  const activeUserIdSet = new Set(input.activeUserIds);
  const activeAssignments = input.currentAssignments.filter((assignment) =>
    activeUserIdSet.has(assignment.userId),
  );
  const retainedAssignments = activeAssignments.slice(
    0,
    input.ctx.licensedSeatCount,
  );
  const retainedUserIds = new Set(
    retainedAssignments.map((assignment) => assignment.userId),
  );
  await releaseAssignments(
    input.ctx,
    input.currentAssignments.filter(
      (assignment) => !retainedUserIds.has(assignment.userId),
    ),
  );

  const availableSeatCount = Math.max(
    0,
    input.ctx.licensedSeatCount - retainedAssignments.length,
  );
  await assignSeats(
    input.ctx,
    input.preferredUserIds
      .filter(
        (userId) => activeUserIdSet.has(userId) && !retainedUserIds.has(userId),
      )
      .slice(0, availableSeatCount),
  );
}

/** Reconciles stable assignments against roster membership and licensed capacity. */
export async function reconcileOrganizationBillingSeats(input: {
  readonly executor: DatabaseSession;
  /** Newly paid capacity, such as a Stripe upgrade, recorded as its own event. */
  readonly licensedSeatCount?: number;
  /**
   * The Members group's reachable users as roster sync just read them in this
   * transaction, which holds the organization's write lock and has not
   * written principal states since, so a second read would return the same
   * set. Read here when absent.
   */
  readonly memberReachableUserIds?: readonly string[];
  readonly now?: Date;
  readonly organizationId: string;
  readonly skipStripeSeatSync?: boolean;
  readonly source: BillingSeatSource;
}): Promise<void> {
  const now = input.now ?? new Date();
  const billing = await loadBillingSeatState({
    executor: input.executor,
    organizationId: input.organizationId,
  });
  if (!billing || !organizationCanSync(billing, now)) {
    return;
  }

  const activeUserIds =
    input.memberReachableUserIds ??
    (await listUsersReachableFromCurrentGroup({
      executor: input.executor,
      groupId: billing.memberGroupId,
    }));
  const activeAdminUserIds = await listUsersReachableFromCurrentGroup({
    executor: input.executor,
    groupId: billing.adminGroupId,
  });
  const requiredSeatCount =
    input.licensedSeatCount ??
    requiredLicensedSeatCount(billing, activeUserIds.length);
  const openAssignments = await listOpenOrganizationSeatAssignments(
    input.executor,
    input.organizationId,
  );
  const nextSeatPeriodKey = organizationSeatPeriodKey(billing);
  const events: SeatEventInsert[] = [];
  const ctx: SeatReconciliationContext = {
    activeSeatCount: activeUserIds.length,
    billing,
    events,
    executor: input.executor,
    licensedSeatCount: requiredSeatCount,
    now,
    source: input.source,
  };
  if (requiredSeatCount !== billing.seatCount) {
    await updateLicensedSeatCount(
      ctx,
      licensedSeatCountChangeEventType(billing.seatCount, requiredSeatCount),
    );
  }
  const { currentAssignments, preferredUserIds } =
    await rotateOpenAssignmentsToBillingPeriod({
      activeAdminUserIds,
      activeUserIds,
      ctx,
      openAssignments,
      // A null key is a pre-column row being lazily initialized, not proof of a
      // renewal. Preserve its current-period paid high-water on first touch.
      periodChanged:
        billing.seatPeriodKey !== null &&
        billing.seatPeriodKey !== nextSeatPeriodKey,
    });

  await reconcileSeatAssignments({
    activeUserIds,
    ctx,
    currentAssignments,
    preferredUserIds,
  });

  await input.executor
    .update(organizationBilling)
    .set({ seatPeriodKey: nextSeatPeriodKey, updatedAt: now })
    .where(eq(organizationBilling.organizationId, input.organizationId));
  if (!input.skipStripeSeatSync) {
    await reconcileOrganizationStripeSeatState({
      executor: input.executor,
      hasStripeSubscription: billing.hasStripeSubscription,
      isOperator: billing.isOperator,
      licensedSeatCount: requiredSeatCount,
      now,
      organizationId: input.organizationId,
      providerProductId: billing.providerProductId,
      seatPeriodKey: nextSeatPeriodKey,
    });
  }

  await insertSeatEvents(input.executor, events);
}
