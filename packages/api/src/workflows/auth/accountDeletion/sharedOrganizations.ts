import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingProvider,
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
import type { StripeApiDeps } from "../../../billing/stripeApi";
import {
  resolveOrganizationSubscriptionOwnership,
  resolveStripeBindingOwnershipState,
  type StripeBindingOwnershipState,
} from "../../billing/organizationSubscriptionSource";
import { hasStripeBindingIdentity } from "../../billing/stripe/stripeBindingPolicy";
import { listUsersReachableFromCurrentGroup } from "../../organizations/principalReachability";
import type {
  AccountDeletionStripeCheckoutState,
  AccountDeletionStripeTarget,
} from "./types";

function isUnexpiredCheckoutAttempt(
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

export function classifyStripeCheckoutState(
  checkoutAttemptId: string | null,
  checkoutAttemptExpiresAt: Date | null,
  now: Date,
): AccountDeletionStripeCheckoutState {
  if (checkoutAttemptId === null) {
    return { kind: "none" };
  }
  return isUnexpiredCheckoutAttempt(
    checkoutAttemptId,
    checkoutAttemptExpiresAt,
    now,
  )
    ? { attemptId: checkoutAttemptId, kind: "pending" }
    : { attemptId: checkoutAttemptId, kind: "expired" };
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
  readonly provider: OrganizationBillingProvider | null;
  readonly providerCustomerId: string | null;
  readonly providerProductId: string | null;
  readonly stripeCustomerId: string | null;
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
  provider: organizationBilling.provider,
  providerCustomerId: organizationBilling.providerCustomerId,
  providerProductId: organizationBilling.providerProductId,
  stripeCustomerId: organizationBillingStripeSeats.customerId,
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
  readonly stripeBinding: StripeBindingOwnershipState;
}> {
  if (org.billingStatus === "purged") {
    return { hasActiveBilling: false, stripeBinding: "none" };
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
    stripeBinding,
  };
}

function buildBuyerSharedStripeTarget(input: {
  readonly canCancelDirectly: boolean;
  readonly isCheckoutBuyer: boolean;
  readonly now: Date;
  readonly org: SharedOrganizationRow;
  readonly ownsSubscription: boolean;
}): AccountDeletionStripeTarget | null {
  const { isCheckoutBuyer, now, org, ownsSubscription } = input;
  const checkout: AccountDeletionStripeCheckoutState = isCheckoutBuyer
    ? classifyStripeCheckoutState(
        org.checkoutAttemptId,
        org.checkoutAttemptExpiresAt,
        now,
      )
    : { kind: "none" };
  const stripeCustomerId = ownsSubscription ? org.stripeCustomerId : null;
  const stripeSubscriptionId = ownsSubscription
    ? org.stripeSubscriptionId
    : null;
  const hasStripeSeatBinding =
    ownsSubscription &&
    (hasStripeBindingIdentity({
      subscriptionId: org.stripeSubscriptionId,
      subscriptionItemId: org.stripeSubscriptionItemId,
    }) ||
      stripeCustomerId !== null);
  if (
    !input.canCancelDirectly &&
    !hasStripeSeatBinding &&
    checkout.kind === "none"
  ) {
    return null;
  }
  return {
    hasStripeSeatBinding,
    isPersonal: false,
    organizationId: org.organizationId,
    ownsSubscription,
    snapshot: {
      canCancelDirectly: input.canCancelDirectly,
      checkout,
      stripeCustomerId,
      stripeSubscriptionId,
    },
  };
}

function inspectBuyerSharedBilling(input: {
  readonly now: Date;
  readonly org: SharedOrganizationRow;
  readonly stripe?: StripeApiDeps | undefined;
  readonly stripeBinding: StripeBindingOwnershipState;
  readonly userId: string;
}): {
  readonly hasActiveNativeSubscription: boolean;
  readonly stripeTarget: AccountDeletionStripeTarget | null;
} {
  const { now, org, stripe, stripeBinding, userId } = input;
  if (org.billingStatus === null || org.billingStatus === "purged") {
    return { hasActiveNativeSubscription: false, stripeTarget: null };
  }
  const isProviderBuyer = org.providerCustomerId === userId;
  const isCheckoutBuyer = org.checkoutAttemptUserId === userId;
  if (!isProviderBuyer && !isCheckoutBuyer) {
    return { hasActiveNativeSubscription: false, stripeTarget: null };
  }
  const ownership = resolveOrganizationSubscriptionOwnership({
    provider: org.provider,
    providerCustomerId: org.providerCustomerId,
    providerProductId: org.providerProductId,
    status: org.billingStatus,
    ...(stripe ? { stripe } : {}),
    stripeBinding,
  });
  const ownsSubscription =
    isProviderBuyer || (org.providerCustomerId === null && isCheckoutBuyer);
  const hasActiveNativeSubscription =
    isProviderBuyer &&
    ownership.subscriptionSource === "native" &&
    (org.billingStatus === "active" || org.billingStatus === "trialing") &&
    org.currentPeriodEndsAt !== null &&
    org.currentPeriodEndsAt > now;

  return {
    hasActiveNativeSubscription,
    stripeTarget: buildBuyerSharedStripeTarget({
      canCancelDirectly: ownsSubscription && ownership.canCancelDirectly,
      isCheckoutBuyer,
      now,
      org,
      ownsSubscription,
    }),
  };
}

async function classifySharedOrganization(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly org: SharedOrganizationRow;
    readonly stripe?: StripeApiDeps | undefined;
    readonly userId: string;
  },
): Promise<
  | {
      readonly kind: "blocking";
      readonly organization: AccountDeletionBlockingOrganizationResponse;
    }
  | {
      readonly hasActiveNativeSubscription: boolean;
      readonly kind: "leaving";
      readonly organizationId: string;
      readonly schedulePurge: boolean;
      readonly stripeTarget: AccountDeletionStripeTarget | null;
    }
> {
  const { now, org, stripe, userId } = input;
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

  if (
    !isPurged &&
    callerIsAdmin &&
    !hasOtherActiveAdmin &&
    (otherActiveMemberCount > 0 || billing.hasActiveBilling)
  ) {
    return {
      kind: "blocking",
      organization: {
        hasActiveBilling: billing.hasActiveBilling,
        memberCount: activeRosterUserIds.length,
        organizationId: org.organizationId,
      },
    };
  }
  const buyerBilling = inspectBuyerSharedBilling({
    now,
    org,
    stripe,
    stripeBinding: billing.stripeBinding,
    userId,
  });
  return {
    hasActiveNativeSubscription: buyerBilling.hasActiveNativeSubscription,
    kind: "leaving",
    organizationId: org.organizationId,
    schedulePurge:
      !isPurged && !billing.hasActiveBilling && !hasOtherReachableUser,
    stripeTarget: buyerBilling.stripeTarget,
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
    readonly stripe?: StripeApiDeps | undefined;
    readonly userId: string;
  },
): Promise<{
  readonly blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[];
  readonly buyerSharedStripeTargets: AccountDeletionStripeTarget[];
  readonly hasActiveBuyerNativeSubscription: boolean;
  readonly leavingSharedOrganizationIds: string[];
  readonly purgingSharedOrganizationIds: string[];
}> {
  const { activeSharedOrgs, buyerSharedOrgs } =
    await querySharedOrganizationsForUser(executor, input);

  const blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[] =
    [];
  const buyerSharedStripeTargets: AccountDeletionStripeTarget[] = [];
  const leavingSharedOrganizationIds: string[] = [];
  const purgingSharedOrganizationIds: string[] = [];
  let hasActiveBuyerNativeSubscription = false;
  const inspectedIds = new Set<string>();

  for (const org of activeSharedOrgs) {
    inspectedIds.add(org.organizationId);
    const result = await classifySharedOrganization(executor, {
      now: input.now,
      org,
      stripe: input.stripe,
      userId: input.userId,
    });
    if (result.kind === "blocking") {
      blockingSharedOrganizations.push(result.organization);
      continue;
    }
    leavingSharedOrganizationIds.push(result.organizationId);
    if (result.schedulePurge) {
      purgingSharedOrganizationIds.push(result.organizationId);
    }
    hasActiveBuyerNativeSubscription ||= result.hasActiveNativeSubscription;
    if (result.stripeTarget) {
      buyerSharedStripeTargets.push(result.stripeTarget);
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
    const buyerBilling = inspectBuyerSharedBilling({
      now: input.now,
      org,
      stripe: input.stripe,
      stripeBinding: billing.stripeBinding,
      userId: input.userId,
    });
    hasActiveBuyerNativeSubscription ||=
      buyerBilling.hasActiveNativeSubscription;
    if (buyerBilling.stripeTarget) {
      buyerSharedStripeTargets.push(buyerBilling.stripeTarget);
    }
  }

  buyerSharedStripeTargets.sort((left, right) =>
    compareCanonicalStrings(left.organizationId, right.organizationId),
  );
  return {
    blockingSharedOrganizations,
    buyerSharedStripeTargets,
    hasActiveBuyerNativeSubscription,
    leavingSharedOrganizationIds,
    purgingSharedOrganizationIds,
  };
}
