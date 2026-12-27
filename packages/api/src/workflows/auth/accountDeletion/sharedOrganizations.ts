import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingStatus,
  organizationBilling,
  organizationBillingStripeSeats,
  organizationRosterEntries,
  organizations,
  users,
} from "@tearleads/api-shared/schema";
import type { AccountDeletionBlockingOrganizationResponse } from "@tearleads/validators/response";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { organizationCanSync } from "../../../billing/organizationBilling";
import { resolveStripeBindingOwnershipState } from "../../billing/organizationSubscriptionSource";
import { listUsersReachableFromCurrentGroup } from "../../organizations/principalReachability";

export function isUnexpiredCheckoutAttempt(
  checkoutAttemptId: string | null,
  checkoutAttemptExpiresAt: Date | null,
  now: Date,
): boolean {
  return (
    checkoutAttemptId !== null &&
    (checkoutAttemptExpiresAt === null ||
      checkoutAttemptExpiresAt.getTime() > now.getTime())
  );
}

export async function listActiveNonDeletedRosterUserIds(
  executor: DatabaseSession,
  organizationId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ userId: organizationRosterEntries.userId })
    .from(organizationRosterEntries)
    .innerJoin(users, eq(users.id, organizationRosterEntries.userId))
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.status, "active"),
        isNull(users.deletedAt),
      ),
    );
  return rows.map((row) => row.userId);
}

interface SharedOrganizationRow {
  readonly adminGroupId: string;
  readonly billingStatus: OrganizationBillingStatus | null;
  readonly checkoutAttemptExpiresAt: Date | null;
  readonly checkoutAttemptId: string | null;
  readonly currentPeriodEndsAt: Date | null;
  readonly memberGroupId: string;
  readonly organizationId: string;
  readonly stripePriceId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly stripeSubscriptionItemId: string | null;
  readonly trialEndsAt: Date | null;
}

async function sharedOrganizationHasActiveBilling(
  executor: DatabaseSession,
  org: SharedOrganizationRow,
  now: Date,
): Promise<boolean> {
  if (org.billingStatus === "purged") {
    return false;
  }
  if (
    org.billingStatus !== null &&
    organizationCanSync(
      {
        currentPeriodEndsAt: org.currentPeriodEndsAt,
        status: org.billingStatus,
        trialEndsAt: org.trialEndsAt,
      },
      now,
    )
  ) {
    return true;
  }
  if (
    isUnexpiredCheckoutAttempt(
      org.checkoutAttemptId,
      org.checkoutAttemptExpiresAt,
      now,
    )
  ) {
    return true;
  }
  if (org.billingStatus === null) {
    return false;
  }
  const stripeBinding = await resolveStripeBindingOwnershipState({
    billingStatus: org.billingStatus,
    binding: {
      priceId: org.stripePriceId,
      subscriptionId: org.stripeSubscriptionId,
      subscriptionItemId: org.stripeSubscriptionItemId,
    },
    executor,
    organizationId: org.organizationId,
  });
  return stripeBinding === "active" || stripeBinding === "quarantined_live";
}

async function classifySharedOrganization(
  executor: DatabaseSession,
  org: SharedOrganizationRow,
  userId: string,
  now: Date,
): Promise<
  | {
      readonly kind: "blocking";
      readonly organization: AccountDeletionBlockingOrganizationResponse;
    }
  | {
      readonly kind: "leaving";
      readonly organizationId: string;
      readonly schedulePurge: boolean;
    }
> {
  const isPurged = org.billingStatus === "purged";
  const activeRosterUserIds = await listActiveNonDeletedRosterUserIds(
    executor,
    org.organizationId,
  );
  const activeRosterSet = new Set(activeRosterUserIds);
  const [adminUserIds, memberGroupUserIds] = isPurged
    ? [[], []]
    : await Promise.all([
        listUsersReachableFromCurrentGroup({
          executor,
          groupId: org.adminGroupId,
        }),
        listUsersReachableFromCurrentGroup({
          executor,
          groupId: org.memberGroupId,
        }),
      ]);
  const callerIsAdmin = adminUserIds.includes(userId);
  const hasOtherActiveAdmin = adminUserIds.some(
    (adminUserId) => adminUserId !== userId && activeRosterSet.has(adminUserId),
  );
  const otherActiveMemberCount = activeRosterUserIds.filter(
    (memberId) => memberId !== userId,
  ).length;
  const hasOtherReachableUser = [
    ...activeRosterUserIds,
    ...adminUserIds,
    ...memberGroupUserIds,
  ].some((memberId) => memberId !== userId);
  const hasActiveBilling = await sharedOrganizationHasActiveBilling(
    executor,
    org,
    now,
  );

  if (
    !isPurged &&
    callerIsAdmin &&
    !hasOtherActiveAdmin &&
    (otherActiveMemberCount > 0 || hasActiveBilling)
  ) {
    return {
      kind: "blocking",
      organization: {
        hasActiveBilling,
        memberCount: activeRosterUserIds.length,
        organizationId: org.organizationId,
      },
    };
  }
  return {
    kind: "leaving",
    organizationId: org.organizationId,
    schedulePurge: !isPurged && !hasActiveBilling && !hasOtherReachableUser,
  };
}

export async function inspectSharedOrganizations(
  executor: DatabaseSession,
  input: {
    readonly defaultOrganizationId: string;
    readonly now: Date;
    readonly userId: string;
  },
): Promise<{
  readonly blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[];
  readonly leavingSharedOrganizationIds: string[];
  readonly purgingSharedOrganizationIds: string[];
}> {
  const sharedOrgs = await executor
    .select({
      adminGroupId: organizations.adminGroupId,
      billingStatus: organizationBilling.status,
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      memberGroupId: organizations.memberGroupId,
      organizationId: organizations.id,
      stripePriceId: organizationBillingStripeSeats.priceId,
      stripeSubscriptionId: organizationBillingStripeSeats.subscriptionId,
      stripeSubscriptionItemId:
        organizationBillingStripeSeats.subscriptionItemId,
      trialEndsAt: organizationBilling.trialEndsAt,
    })
    .from(organizationRosterEntries)
    .innerJoin(
      organizations,
      eq(organizations.id, organizationRosterEntries.organizationId),
    )
    .leftJoin(
      organizationBilling,
      eq(organizationBilling.organizationId, organizations.id),
    )
    .leftJoin(
      organizationBillingStripeSeats,
      eq(organizationBillingStripeSeats.organizationId, organizations.id),
    )
    .where(
      and(
        eq(organizationRosterEntries.userId, input.userId),
        eq(organizationRosterEntries.status, "active"),
        ne(
          organizationRosterEntries.organizationId,
          input.defaultOrganizationId,
        ),
      ),
    )
    .orderBy(asc(organizations.id));

  const blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[] =
    [];
  const leavingSharedOrganizationIds: string[] = [];
  const purgingSharedOrganizationIds: string[] = [];
  for (const org of sharedOrgs) {
    const result = await classifySharedOrganization(
      executor,
      org,
      input.userId,
      input.now,
    );
    if (result.kind === "blocking") {
      blockingSharedOrganizations.push(result.organization);
    } else {
      leavingSharedOrganizationIds.push(result.organizationId);
      if (result.schedulePurge) {
        purgingSharedOrganizationIds.push(result.organizationId);
      }
    }
  }
  return {
    blockingSharedOrganizations,
    leavingSharedOrganizationIds,
    purgingSharedOrganizationIds,
  };
}
