import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingProvider,
  type OrganizationBillingStatus,
  organizationBilling,
  organizationBillingStripeSeats,
  organizationRosterEntries,
  organizations,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { OrganizationBillingSubscriptionSource } from "@tearleads/validators/response";
import { and, desc, eq, gt, gte, inArray } from "drizzle-orm";
import {
  createTrialBillingFields,
  type OrganizationBilling,
  organizationSeatPeriodKey,
} from "../../billing/organizationBilling";
import type { StripeApiDeps } from "../../billing/stripeApi";
import { requireDirectOrganizationAccess } from "../organizations/access";
import { OrganizationManagerError } from "../organizations/errors";
import { withOrganizationAdminTransaction } from "../organizations/mutationAccess";
import { listUsersReachableFromCurrentGroup } from "../organizations/principalReachability";
import {
  applyBillingLapse,
  loadOrganizationBilling,
  type OrganizationBillingRow,
  resolveOrganizationBilling,
} from "./organizationBillingState";
import { reconcileOrganizationBillingSeats } from "./organizationSeats";
import { loadOrganizationBillingSeatUsage } from "./organizationSeatUsage";
import {
  resolveOrganizationSubscriptionOwnershipInTransaction,
  resolveStripeBindingOwnershipState,
  type StripeBindingOwnershipState,
} from "./organizationSubscriptionSource";
import {
  freeTrialLifecycleSourceId,
  recordFreeTrialInitialized,
} from "./organizationTrialLifecycle";
import { resolvePendingStripeSeatCount } from "./stripe/stripePlanChange";

/**
 * Starts an organization's free sync trial. Admin-only. A `local` organization
 * transitions to `trialing`; an already `trialing`/`active` organization is
 * returned unchanged (idempotent); a lapsed organization
 * (`disabled`, `deleting`, `purged`) cannot re-trial and must subscribe.
 */
async function startOrganizationTrialInTransaction(input: {
  executor: DatabaseSession;
  now: Date;
  organizationId: string;
  sessionUserId: string;
}): Promise<OrganizationBilling> {
  await requireDirectOrganizationAccess({
    executor: input.executor,
    organizationId: input.organizationId,
    requireAdmin: true,
    userId: input.sessionUserId,
  });

  const billing = await resolveOrganizationBilling(
    input.executor,
    input.organizationId,
    input.now,
  );
  if (billing.status === "trialing" || billing.status === "active") {
    return billing;
  }
  if (billing.status !== "local") {
    throw new OrganizationManagerError(
      "Organization trial is no longer available",
      409,
    );
  }

  const { status, trialEndsAt } = createTrialBillingFields(input.now);
  const seatPeriodKey = organizationSeatPeriodKey({
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    status,
    trialEndsAt,
  });
  const [updated] = await input.executor
    .update(organizationBilling)
    .set({
      status,
      trialEndsAt,
      seatPeriodKey,
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: trialEndsAt,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(organizationBilling.organizationId, input.organizationId),
        eq(organizationBilling.status, "local"),
      ),
    )
    .returning({ organizationId: organizationBilling.organizationId });

  if (!updated) {
    const latest = applyBillingLapse(
      await loadOrganizationBilling(input.executor, input.organizationId),
      input.now,
    );
    if (latest.status === "trialing" || latest.status === "active") {
      return latest;
    }
    throw new OrganizationManagerError(
      "Organization trial is no longer available",
      409,
    );
  }

  const sourceId = freeTrialLifecycleSourceId(
    input.organizationId,
    trialEndsAt,
  );
  await reconcileOrganizationBillingSeats({
    executor: input.executor,
    now: input.now,
    organizationId: input.organizationId,
    source: {
      sourceId,
      sourceType: "billing_transition",
    },
  });
  await recordFreeTrialInitialized({
    executor: input.executor,
    organizationId: input.organizationId,
    sourceId,
    trialEndsAt,
    trialStartedAt: input.now,
  });

  return loadOrganizationBilling(input.executor, input.organizationId);
}

export interface OrganizationBillingSummary {
  readonly activeMemberCount: number;
  readonly assignedSeatCount: number;
  readonly assignedUserIds: readonly string[];
  readonly billing: OrganizationBilling;
  readonly currentUserHasSyncSeat: boolean;
  readonly pendingSeatCount: number | null;
  readonly subscriptionSource: OrganizationBillingSubscriptionSource | null;
  readonly canCancelDirectly: boolean;
}

async function loadOrganizationBillingSummaryInTransaction(input: {
  readonly billing: OrganizationBilling;
  readonly effectiveBilling: OrganizationBillingRow;
  readonly executor: DatabaseSession;
  readonly knownMemberGroupId?: string | undefined;
  readonly organizationId: string;
  readonly persisted: OrganizationBillingRow;
  readonly sessionUserId: string;
  readonly stripe?: StripeApiDeps | undefined;
}): Promise<OrganizationBillingSummary> {
  const activeMemberCount = await countActiveOrganizationMembers(
    input.executor,
    input.organizationId,
    input.knownMemberGroupId,
  );
  const seatUsage = await loadOrganizationBillingSeatUsage({
    executor: input.executor,
    organizationId: input.organizationId,
    sessionUserId: input.sessionUserId,
  });
  const ownership = await resolveOrganizationSubscriptionOwnershipInTransaction(
    {
      executor: input.executor,
      organizationId: input.organizationId,
      persisted: input.persisted,
      ...(input.stripe ? { stripe: input.stripe } : {}),
    },
  );
  // A store schedules a native change; a Stripe subscription renews at the
  // plan an administrator chose.
  const pendingSeatCount =
    ownership.subscriptionSource === "stripe"
      ? await resolvePendingStripeSeatCount(
          input.executor,
          input.organizationId,
          input.effectiveBilling,
        )
      : await resolvePendingNativeSeatCount(
          input.executor,
          input.organizationId,
          input.effectiveBilling,
        );
  return {
    activeMemberCount,
    billing: input.billing,
    pendingSeatCount,
    ...ownership,
    ...seatUsage,
  };
}

export async function runGetOrganizationBillingWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
  deps: { readonly now?: Date; readonly stripe?: StripeApiDeps } = {},
): Promise<OrganizationBillingSummary> {
  const now = deps.now ?? new Date();
  return db.transaction(async (tx) => {
    // Ownership reads the persisted row: a lapsed period whose renewal webhook
    // is still in flight must not look ownerless and re-offer checkout.
    const persisted = await loadOrganizationBilling(tx, organizationId);
    const billing = applyBillingLapse(persisted, now);
    let knownMemberGroupId: string | undefined;
    if (billing.status === "deleting" || billing.status === "purged") {
      const [retainedMember] = await tx
        .select({ id: organizationRosterEntries.id })
        .from(organizationRosterEntries)
        .where(
          and(
            eq(organizationRosterEntries.organizationId, organizationId),
            eq(organizationRosterEntries.userId, sessionUserId),
            eq(organizationRosterEntries.status, "active"),
          ),
        )
        .limit(1);
      if (!retainedMember) {
        throw new OrganizationManagerError("Organization access denied", 403);
      }
    } else {
      const access = await requireDirectOrganizationAccess({
        executor: tx,
        organizationId,
        userId: sessionUserId,
      });
      knownMemberGroupId = access.organization.memberGroupId;
    }
    return loadOrganizationBillingSummaryInTransaction({
      billing,
      effectiveBilling: billing,
      executor: tx,
      knownMemberGroupId,
      organizationId,
      persisted,
      sessionUserId,
      stripe: deps.stripe,
    });
  });
}

const PENDING_CHANGE_RESOLUTION_EVENT_TYPES = [
  "INITIAL_PURCHASE",
  "EXPIRATION",
  "SUBSCRIPTION_PAUSED",
  "TRANSFER",
] as const;
const PENDING_CHANGE_WITHOUT_PERIOD_START_RESOLUTION_EVENT_TYPES = [
  ...PENDING_CHANGE_RESOLUTION_EVENT_TYPES,
  "RENEWAL",
] as const;

/**
 * Latest accepted PRODUCT_CHANGE that its destination's effective event has
 * not consumed; every stored PRODUCT_CHANGE row uses its destination product id.
 */
async function resolvePendingNativeSeatCount(
  executor: DatabaseSession,
  organizationId: string,
  billing: OrganizationBillingRow,
): Promise<number | null> {
  if (billing.status !== "active") return null;
  const currentTier = getSyncBillingTierForNativeProduct(
    billing.providerProductId,
  );
  if (!currentTier || currentTier.seatLimit !== billing.seatCount) return null;
  if (billing.providerCustomerId === null) return null;

  const [change] = await executor
    .select({
      occurredAt: revenuecatWebhookEvents.eventTimestamp,
      productId: revenuecatWebhookEvents.productId,
    })
    .from(revenuecatWebhookEvents)
    .where(
      and(
        eq(revenuecatWebhookEvents.organizationId, organizationId),
        eq(revenuecatWebhookEvents.eventType, "PRODUCT_CHANGE"),
        eq(revenuecatWebhookEvents.outcome, "applied"),
        eq(revenuecatWebhookEvents.appUserId, billing.providerCustomerId),
        billing.currentPeriodStartsAt
          ? gte(
              revenuecatWebhookEvents.eventTimestamp,
              billing.currentPeriodStartsAt,
            )
          : undefined,
      ),
    )
    .orderBy(
      desc(revenuecatWebhookEvents.eventTimestamp),
      desc(revenuecatWebhookEvents.createdAt),
      desc(revenuecatWebhookEvents.id),
    )
    .limit(1);
  const pendingTier = getSyncBillingTierForNativeProduct(change?.productId);
  if (!change || !pendingTier || pendingTier.id === currentTier.id) return null;

  const [resolution] = await executor
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(
      and(
        eq(revenuecatWebhookEvents.organizationId, organizationId),
        eq(revenuecatWebhookEvents.outcome, "applied"),
        eq(revenuecatWebhookEvents.appUserId, billing.providerCustomerId),
        gt(revenuecatWebhookEvents.eventTimestamp, change.occurredAt),
        inArray(
          revenuecatWebhookEvents.eventType,
          billing.currentPeriodStartsAt === null
            ? PENDING_CHANGE_WITHOUT_PERIOD_START_RESOLUTION_EVENT_TYPES
            : PENDING_CHANGE_RESOLUTION_EVENT_TYPES,
        ),
      ),
    )
    .orderBy(
      desc(revenuecatWebhookEvents.eventTimestamp),
      desc(revenuecatWebhookEvents.createdAt),
      desc(revenuecatWebhookEvents.id),
    )
    .limit(1);
  return resolution ? null : pendingTier.seatLimit;
}

/**
 * `knownMemberGroupId` is the immutable id an access check in this
 * transaction already read; without it the organization row is read here.
 */
async function countActiveOrganizationMembers(
  executor: DatabaseSession,
  organizationId: string,
  knownMemberGroupId?: string,
): Promise<number> {
  const memberGroupId =
    knownMemberGroupId ??
    (await readOrganizationMemberGroupId(executor, organizationId));
  return (
    await listUsersReachableFromCurrentGroup({
      executor,
      groupId: memberGroupId,
    })
  ).length;
}

async function readOrganizationMemberGroupId(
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

/**
 * Reads the provider customer reference an organization's manage-subscription
 * link needs — the billing provider and the provider-side customer id. Admin
 * only, since managing/cancelling a subscription is an admin action (unlike the
 * billing GET, which any direct member may read). Returns the raw ids so the
 * service layer can perform the provider lookup OUTSIDE this transaction — an
 * external HTTP call must never run while the DB transaction (and its locks) is
 * open.
 */
export async function runResolveOrganizationBillingCustomerWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
): Promise<{
  provider: OrganizationBillingProvider | null;
  providerCustomerId: string | null;
  providerProductId: string | null;
  providerSubscriptionId: string | null;
  providerTransactionId: string | null;
  stripeBinding: StripeBindingOwnershipState;
  status: OrganizationBillingStatus;
}> {
  return withOrganizationAdminTransaction(
    db,
    { organizationId, userId: sessionUserId },
    async (tx) => {
      const [row] = await tx
        .select({
          provider: organizationBilling.provider,
          providerCustomerId: organizationBilling.providerCustomerId,
          providerProductId: organizationBilling.providerProductId,
          providerSubscriptionId: organizationBilling.providerSubscriptionId,
          providerTransactionId: organizationBilling.providerTransactionId,
          stripePriceId: organizationBillingStripeSeats.priceId,
          stripeSubscriptionId: organizationBillingStripeSeats.subscriptionId,
          stripeSubscriptionItemId:
            organizationBillingStripeSeats.subscriptionItemId,
          status: organizationBilling.status,
        })
        .from(organizationBilling)
        .leftJoin(
          organizationBillingStripeSeats,
          eq(
            organizationBillingStripeSeats.organizationId,
            organizationBilling.organizationId,
          ),
        )
        .where(eq(organizationBilling.organizationId, organizationId))
        .limit(1);
      if (!row) {
        throw new OrganizationManagerError(
          "Organization billing not found",
          404,
        );
      }
      const stripeBinding = await resolveStripeBindingOwnershipState({
        billingStatus: row.status,
        binding: {
          priceId: row.stripePriceId,
          subscriptionId: row.stripeSubscriptionId,
          subscriptionItemId: row.stripeSubscriptionItemId,
        },
        executor: tx,
        organizationId,
      });
      return {
        provider: row.provider,
        providerCustomerId: row.providerCustomerId,
        providerProductId: row.providerProductId,
        providerSubscriptionId: row.providerSubscriptionId,
        providerTransactionId: row.providerTransactionId,
        stripeBinding,
        status: row.status,
      };
    },
  );
}

export async function runStartOrganizationTrialWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
  now: Date = new Date(),
): Promise<OrganizationBillingSummary> {
  return db.transaction(async (tx) => {
    const billing = await startOrganizationTrialInTransaction({
      executor: tx,
      now,
      organizationId,
      sessionUserId,
    });
    // The idempotent path returns an already trialing or active organization
    // unchanged, so its owner has to come from the persisted row too.
    const persisted = await loadOrganizationBilling(tx, organizationId);
    const effectiveBilling = applyBillingLapse(persisted, now);
    return loadOrganizationBillingSummaryInTransaction({
      billing,
      effectiveBilling,
      executor: tx,
      organizationId,
      persisted,
      sessionUserId,
    });
  });
}
