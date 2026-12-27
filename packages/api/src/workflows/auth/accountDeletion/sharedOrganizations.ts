import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingStatus,
  organizationBilling,
  organizationBillingStripeSeats,
  organizationRosterEntries,
  organizations,
  users,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import type { AccountDeletionBlockingOrganizationResponse } from "@tearleads/validators/response";
import { and, asc, eq, isNull, ne, or } from "drizzle-orm";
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
  readonly checkoutAttemptUserId: string | null;
  readonly currentPeriodEndsAt: Date | null;
  readonly memberGroupId: string;
  readonly organizationId: string;
  readonly providerCustomerId: string | null;
  readonly stripePriceId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly stripeSubscriptionItemId: string | null;
  readonly trialEndsAt: Date | null;
}

const sharedOrganizationSelection = {
  adminGroupId: organizations.adminGroupId,
  billingStatus: organizationBilling.status,
  checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
  checkoutAttemptId: organizationBilling.checkoutAttemptId,
  checkoutAttemptUserId: organizationBilling.checkoutAttemptUserId,
  currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
  memberGroupId: organizations.memberGroupId,
  organizationId: organizations.id,
  providerCustomerId: organizationBilling.providerCustomerId,
  stripePriceId: organizationBillingStripeSeats.priceId,
  stripeSubscriptionId: organizationBillingStripeSeats.subscriptionId,
  stripeSubscriptionItemId: organizationBillingStripeSeats.subscriptionItemId,
  trialEndsAt: organizationBilling.trialEndsAt,
};

async function inspectSharedOrganizationBilling(
  executor: DatabaseSession,
  org: SharedOrganizationRow,
  now: Date,
): Promise<{
  readonly hasActiveBilling: boolean;
  readonly hasLiveStripeBinding: boolean;
  readonly hasUnexpiredCheckout: boolean;
}> {
  if (org.billingStatus === "purged") {
    return {
      hasActiveBilling: false,
      hasLiveStripeBinding: false,
      hasUnexpiredCheckout: false,
    };
  }
  const hasUnexpiredCheckout = isUnexpiredCheckoutAttempt(
    org.checkoutAttemptId,
    org.checkoutAttemptExpiresAt,
    now,
  );
  const canSync =
    org.billingStatus !== null &&
    organizationCanSync(
      {
        currentPeriodEndsAt: org.currentPeriodEndsAt,
        status: org.billingStatus,
        trialEndsAt: org.trialEndsAt,
      },
      now,
    );
  const stripeBinding =
    org.billingStatus === null
      ? "none"
      : await resolveStripeBindingOwnershipState({
          billingStatus: org.billingStatus,
          binding: {
            priceId: org.stripePriceId,
            subscriptionId: org.stripeSubscriptionId,
            subscriptionItemId: org.stripeSubscriptionItemId,
          },
          executor,
          organizationId: org.organizationId,
        });
  const hasLiveStripeBinding =
    stripeBinding === "active" || stripeBinding === "quarantined_live";
  return {
    hasActiveBilling: canSync || hasUnexpiredCheckout || hasLiveStripeBinding,
    hasLiveStripeBinding,
    hasUnexpiredCheckout,
  };
}

function isSharedOrganizationBillingBuyer(
  org: SharedOrganizationRow,
  billing: {
    readonly hasActiveBilling: boolean;
    readonly hasLiveStripeBinding: boolean;
    readonly hasUnexpiredCheckout: boolean;
  },
  userId: string,
): boolean {
  if (!billing.hasActiveBilling) {
    return false;
  }
  if (org.providerCustomerId === userId) {
    return true;
  }
  return (
    org.checkoutAttemptUserId === userId &&
    (billing.hasUnexpiredCheckout || billing.hasLiveStripeBinding)
  );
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
  const billing = await inspectSharedOrganizationBilling(executor, org, now);
  const isSoleAdminBlocker =
    callerIsAdmin &&
    !hasOtherActiveAdmin &&
    (otherActiveMemberCount > 0 || billing.hasActiveBilling);
  const isBuyerBlocker = isSharedOrganizationBillingBuyer(org, billing, userId);

  if (!isPurged && (isSoleAdminBlocker || isBuyerBlocker)) {
    return {
      kind: "blocking",
      organization: {
        hasActiveBilling: billing.hasActiveBilling,
        memberCount: activeRosterUserIds.length,
        organizationId: org.organizationId,
      },
    };
  }
  return {
    kind: "leaving",
    organizationId: org.organizationId,
    schedulePurge:
      !isPurged && !billing.hasActiveBilling && !hasOtherReachableUser,
  };
}

async function querySharedOrganizationsForUser(
  executor: DatabaseSession,
  input: {
    readonly defaultOrganizationId: string;
    readonly userId: string;
  },
): Promise<{
  readonly activeSharedOrgs: readonly SharedOrganizationRow[];
  readonly buyerSharedOrgs: readonly SharedOrganizationRow[];
}> {
  const [activeSharedOrgs, buyerSharedOrgs] = await Promise.all([
    executor
      .select(sharedOrganizationSelection)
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
      .orderBy(asc(organizations.id)),
    executor
      .select(sharedOrganizationSelection)
      .from(organizationBilling)
      .innerJoin(
        organizations,
        eq(organizations.id, organizationBilling.organizationId),
      )
      .leftJoin(
        organizationBillingStripeSeats,
        eq(organizationBillingStripeSeats.organizationId, organizations.id),
      )
      .where(
        and(
          ne(organizationBilling.organizationId, input.defaultOrganizationId),
          or(
            eq(organizationBilling.providerCustomerId, input.userId),
            eq(organizationBilling.checkoutAttemptUserId, input.userId),
          ),
        ),
      )
      .orderBy(asc(organizations.id)),
  ]);
  return { activeSharedOrgs, buyerSharedOrgs };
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
  const { activeSharedOrgs, buyerSharedOrgs } =
    await querySharedOrganizationsForUser(executor, input);

  const blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[] =
    [];
  const leavingSharedOrganizationIds: string[] = [];
  const purgingSharedOrganizationIds: string[] = [];
  const inspectedIds = new Set<string>();
  for (const org of activeSharedOrgs) {
    inspectedIds.add(org.organizationId);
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
  for (const org of buyerSharedOrgs) {
    if (inspectedIds.has(org.organizationId)) {
      continue;
    }
    const billing = await inspectSharedOrganizationBilling(
      executor,
      org,
      input.now,
    );
    if (
      org.billingStatus !== "purged" &&
      isSharedOrganizationBillingBuyer(org, billing, input.userId)
    ) {
      const activeRosterUserIds = await listActiveNonDeletedRosterUserIds(
        executor,
        org.organizationId,
      );
      blockingSharedOrganizations.push({
        hasActiveBilling: billing.hasActiveBilling,
        memberCount: activeRosterUserIds.length,
        organizationId: org.organizationId,
      });
    }
  }
  blockingSharedOrganizations.sort((left, right) =>
    compareCanonicalStrings(left.organizationId, right.organizationId),
  );
  return {
    blockingSharedOrganizations,
    leavingSharedOrganizationIds,
    purgingSharedOrganizationIds,
  };
}
