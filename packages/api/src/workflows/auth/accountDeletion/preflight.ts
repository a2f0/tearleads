import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingStatus,
  organizationBilling,
  organizationRosterEntries,
  organizations,
  users,
  userTwoFactor,
} from "@tearleads/api-shared/schema";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type AccountDeletionBlockingOrganizationResponse,
  type AccountDeletionPersonalBillingResponse,
} from "@tearleads/validators/response";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { organizationCanSync } from "../../../billing/organizationBilling";
import type { StripeApiDeps } from "../../../billing/stripeApi";
import { resolveOrganizationSubscriptionOwnershipInTransaction } from "../../billing/organizationSubscriptionSource";
import { listUsersReachableFromCurrentGroup } from "../../organizations/principalReachability";
import { holdsRootSql } from "../../root/operatorOrganization";
import {
  AccountDeletionError,
  type AccountDeletionPreflightState,
} from "./types";

async function listActiveNonDeletedRosterUserIds(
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
  readonly currentPeriodEndsAt: Date | null;
  readonly organizationId: string;
  readonly trialEndsAt: Date | null;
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
  | { readonly kind: "leaving"; readonly organizationId: string }
> {
  const isPurged = org.billingStatus === "purged";
  const activeRosterUserIds = await listActiveNonDeletedRosterUserIds(
    executor,
    org.organizationId,
  );
  const activeRosterSet = new Set(activeRosterUserIds);
  const adminUserIds = isPurged
    ? []
    : await listUsersReachableFromCurrentGroup({
        executor,
        groupId: org.adminGroupId,
      });
  const callerIsAdmin = adminUserIds.includes(userId);
  const hasOtherActiveAdmin = adminUserIds.some(
    (adminUserId) => adminUserId !== userId && activeRosterSet.has(adminUserId),
  );
  const otherActiveMemberCount = activeRosterUserIds.filter(
    (memberId) => memberId !== userId,
  ).length;
  const hasActiveBilling =
    !isPurged &&
    org.billingStatus !== null &&
    organizationCanSync(
      {
        currentPeriodEndsAt: org.currentPeriodEndsAt,
        status: org.billingStatus,
        trialEndsAt: org.trialEndsAt,
      },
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
  return { kind: "leaving", organizationId: org.organizationId };
}

async function inspectSharedOrganizations(
  executor: DatabaseSession,
  input: {
    readonly defaultOrganizationId: string;
    readonly now: Date;
    readonly userId: string;
  },
): Promise<{
  readonly blockingSharedOrganizations: AccountDeletionBlockingOrganizationResponse[];
  readonly leavingSharedOrganizationIds: string[];
}> {
  const sharedOrgs = await executor
    .select({
      adminGroupId: organizations.adminGroupId,
      billingStatus: organizationBilling.status,
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      organizationId: organizations.id,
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
    }
  }
  return { blockingSharedOrganizations, leavingSharedOrganizationIds };
}

async function inspectPersonalBilling(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly organizationId: string;
    readonly stripe?: StripeApiDeps | undefined;
  },
): Promise<{
  readonly personalBilling: AccountDeletionPersonalBillingResponse;
  readonly personalBillingStatus: OrganizationBillingStatus | null;
}> {
  const [row] = await executor
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, input.organizationId))
    .limit(1);

  const ownership = row
    ? await resolveOrganizationSubscriptionOwnershipInTransaction({
        executor,
        organizationId: input.organizationId,
        persisted: row,
        ...(input.stripe ? { stripe: input.stripe } : {}),
      })
    : { canCancelDirectly: false, subscriptionSource: null };

  const hasActiveNativeSubscription =
    ownership.subscriptionSource === "native" &&
    (row?.status === "active" || row?.status === "trialing") &&
    row.currentPeriodEndsAt !== null &&
    row.currentPeriodEndsAt > input.now;

  return {
    personalBilling: {
      canCancelDirectly: ownership.canCancelDirectly,
      currentPeriodEndsAt: row?.currentPeriodEndsAt?.toISOString() ?? null,
      hasActiveNativeSubscription,
      status: row?.status ?? null,
      subscriptionSource: ownership.subscriptionSource,
    },
    personalBillingStatus: row?.status ?? null,
  };
}

/** Throws the typed 409 refusal if preflight blocks account deletion. */
export function assertAccountDeletionEligible(
  preflight: AccountDeletionPreflightState,
  acknowledgeActiveNativeSubscription: boolean,
): void {
  if (preflight.status.isRootOperator) {
    throw new AccountDeletionError(
      "Platform operators must leave the operator organization's Admins group before deleting their account",
      409,
      ACCOUNT_DELETE_ERROR_CODES.rootForbidden,
    );
  }
  if (preflight.status.blockingSharedOrganizations.length > 0) {
    throw new AccountDeletionError(
      "Transfer administration or remove other members and billing from shared organizations before deleting your account",
      409,
      ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
      preflight.status.blockingSharedOrganizations.map(
        (org) => org.organizationId,
      ),
    );
  }
  if (
    preflight.status.personalBilling.hasActiveNativeSubscription &&
    !acknowledgeActiveNativeSubscription
  ) {
    throw new AccountDeletionError(
      "Acknowledge your active App Store or Google Play subscription before deleting your account",
      409,
      ACCOUNT_DELETE_ERROR_CODES.nativeSubscriptionAcknowledgementRequired,
    );
  }
}

/**
 * Evaluates whether `userId` can delete their account right now, which shared
 * organizations block deletion (sole admin with other active members or active
 * billing), which active shared organizations will be left cleanly, and the
 * personal organization's billing/cancellation state.
 */
export async function evaluateAccountDeletionPreflight(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly stripe?: StripeApiDeps | undefined;
    readonly userId: string;
  },
): Promise<AccountDeletionPreflightState | null> {
  const [user] = await executor
    .select({
      defaultOrganizationId: users.defaultOrganizationId,
      deletedAt: users.deletedAt,
      id: users.id,
      isRoot: holdsRootSql(users.id),
      twoFactorEnabledAt: userTwoFactor.enabledAt,
    })
    .from(users)
    .leftJoin(userTwoFactor, eq(userTwoFactor.userId, users.id))
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!user) {
    return null;
  }

  const { blockingSharedOrganizations, leavingSharedOrganizationIds } =
    await inspectSharedOrganizations(executor, {
      defaultOrganizationId: user.defaultOrganizationId,
      now: input.now,
      userId: input.userId,
    });
  const { personalBilling, personalBillingStatus } =
    await inspectPersonalBilling(executor, {
      now: input.now,
      organizationId: user.defaultOrganizationId,
      stripe: input.stripe,
    });

  return {
    deletedAt: user.deletedAt,
    personalBillingStatus,
    status: {
      blockingSharedOrganizations,
      canDelete: !user.isRoot && blockingSharedOrganizations.length === 0,
      defaultOrganizationId: user.defaultOrganizationId,
      isRootOperator: user.isRoot,
      leavingSharedOrganizationIds,
      personalBilling,
      requiresTwoFactor: Boolean(user.twoFactorEnabledAt),
    },
  };
}
