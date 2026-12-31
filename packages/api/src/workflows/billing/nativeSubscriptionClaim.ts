import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  LAPSED_BILLING_PURGE_GRACE_MS,
  organizationSeatPeriodKey,
} from "../../billing/organizationBilling";
import type { ActiveNativeSubscription } from "../../billing/revenueCatApi";
import { requireDirectOrganizationAccess } from "../organizations/access";
import { OrganizationManagerError } from "../organizations/errors";
import { withOrganizationAdminTransaction } from "../organizations/mutationAccess";
import { assertNativeClaimEligibility } from "./nativeSubscriptionClaimEligibility";
import {
  isOperatorOrganization,
  OPERATOR_ORGANIZATION_BILLING_REASON,
} from "./operatorOrganizationBilling";
import { reconcileOrganizationBillingSeats } from "./organizationSeats";
import { isPurgedPersonalOrganizationReplacement } from "./personalOrganizationTarget";
import type { VerifiedPlayReplacement } from "./revenuecat/revenuecatPlayReplacement";

async function lockBilling(executor: DatabaseSession, organizationId: string) {
  const query = executor
    .select({
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
      organizationId: organizationBilling.organizationId,
      nativeRestoreClaimedAt: organizationBilling.nativeRestoreClaimedAt,
      nativeRestoreUserId: organizationBilling.nativeRestoreUserId,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      providerTransactionId: organizationBilling.providerTransactionId,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .limit(1);
  const [billing] = await query.for("update");
  if (!billing) {
    throw new OrganizationManagerError("Organization billing not found", 404);
  }
  return billing;
}

async function findCurrentOwner(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly subscriptionId: string;
}) {
  const query = input.executor
    .select({
      organizationId: organizationBilling.organizationId,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(
      and(
        eq(organizationBilling.provider, "revenuecat"),
        eq(organizationBilling.providerSubscriptionId, input.subscriptionId),
        ne(organizationBilling.organizationId, input.organizationId),
      ),
    )
    .limit(1);
  const [owner] = await query.for("update");
  return owner ?? null;
}

async function disablePreviousOwner(input: {
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly preserveTerminalStatus: boolean;
}): Promise<void> {
  await input.executor
    .update(organizationBilling)
    .set({
      entitlementId: null,
      provider: null,
      providerCustomerId: null,
      providerProductId: null,
      providerSubscriptionId: null,
      providerTransactionId: null,
      seatCount: 0,
      seatPeriodKey: null,
      updatedAt: input.now,
      ...(input.preserveTerminalStatus
        ? {}
        : {
            currentPeriodEndsAt: null,
            currentPeriodStartsAt: null,
            disabledAt: input.now,
            purgeAfter: new Date(
              input.now.getTime() + LAPSED_BILLING_PURGE_GRACE_MS,
            ),
            status: "disabled" as const,
            trialEndsAt: null,
          }),
    })
    .where(eq(organizationBilling.organizationId, input.organizationId));
}

async function releasePreviousOwnerSeats(input: {
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly sourceId: string;
}): Promise<void> {
  const assignments = await input.executor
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
        eq(
          organizationBillingSeatAssignments.organizationId,
          input.organizationId,
        ),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  if (assignments.length === 0) return;
  await input.executor
    .update(organizationBillingSeatAssignments)
    .set({
      releasedAt: input.now,
      releaseSourceId: input.sourceId,
      releaseSourceType: "provider_event",
      updatedAt: input.now,
    })
    .where(
      inArray(
        organizationBillingSeatAssignments.id,
        assignments.map((assignment) => assignment.id),
      ),
    );
  const events: Array<typeof organizationBillingSeatEvents.$inferInsert> =
    assignments.map((assignment) => ({
      activeSeatCount: 0,
      billingPeriodEndsAt: assignment.billingPeriodEndsAt,
      billingPeriodStartsAt: assignment.billingPeriodStartsAt,
      eventType: "seat_released",
      licensedSeatCount: 0,
      organizationId: input.organizationId,
      quantityDelta: 0,
      sourceId: input.sourceId,
      sourceType: "provider_event",
      userId: assignment.userId,
    }));
  await input.executor.insert(organizationBillingSeatEvents).values(events);
}

async function activateNewOwner(input: {
  readonly appUserId: string;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly seatCount: number;
  readonly subscription: ActiveNativeSubscription;
}): Promise<void> {
  const seatPeriodKey = organizationSeatPeriodKey({
    currentPeriodEndsAt: input.subscription.currentPeriodEndsAt,
    currentPeriodStartsAt: input.subscription.currentPeriodStartsAt,
    status: "active",
    trialEndsAt: null,
  });
  await input.executor
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: null,
      checkoutAttemptId: null,
      checkoutAttemptMode: null,
      checkoutAttemptSeatQuantity: null,
      checkoutAttemptStartedAt: null,
      checkoutAttemptUserId: null,
      currentPeriodEndsAt: input.subscription.currentPeriodEndsAt,
      currentPeriodStartsAt: input.subscription.currentPeriodStartsAt,
      disabledAt: null,
      entitlementId: "sync",
      provider: "revenuecat",
      providerCustomerId: input.appUserId,
      providerProductId: input.subscription.productId,
      providerSubscriptionId: input.subscription.subscriptionId,
      providerTransactionId: input.subscription.subscriptionId,
      purgeAfter: null,
      purgeLeaseId: null,
      purgeStartedAt: null,
      purgedAt: null,
      seatCount: input.seatCount,
      seatPeriodKey,
      status: "active",
      trialEndsAt: null,
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
      updatedAt: input.now,
    })
    .where(eq(organizationBilling.organizationId, input.organizationId));
}

async function applyNativeSubscriptionClaim(input: {
  readonly appUserId: string;
  readonly deleteExpiredStripeBinding: boolean;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly sourceId: string;
  readonly subscription: ActiveNativeSubscription;
}): Promise<{ readonly sourceOrganizationId: string | null }> {
  const tier = getSyncBillingTierForNativeProduct(input.subscription.productId);
  if (!tier) {
    throw new OrganizationManagerError(
      "The native subscription product is not configured for sync billing",
      409,
    );
  }
  if (input.deleteExpiredStripeBinding) {
    await input.executor
      .delete(organizationBillingStripeSeats)
      .where(
        eq(organizationBillingStripeSeats.organizationId, input.organizationId),
      );
  }

  const source = await findCurrentOwner({
    executor: input.executor,
    organizationId: input.organizationId,
    subscriptionId: input.subscription.subscriptionId,
  });
  if (source) {
    await disablePreviousOwner({
      executor: input.executor,
      now: input.now,
      organizationId: source.organizationId,
      preserveTerminalStatus:
        source.status === "deleting" || source.status === "purged",
    });
    await releasePreviousOwnerSeats({
      executor: input.executor,
      now: input.now,
      organizationId: source.organizationId,
      sourceId: input.sourceId,
    });
  }
  await activateNewOwner({
    appUserId: input.appUserId,
    executor: input.executor,
    now: input.now,
    organizationId: input.organizationId,
    seatCount: tier.seatLimit,
    subscription: input.subscription,
  });

  await reconcileOrganizationBillingSeats({
    executor: input.executor,
    now: input.now,
    organizationId: input.organizationId,
    source: {
      sourceId: input.sourceId,
      sourceType: "provider_event",
    },
  });
  return { sourceOrganizationId: source?.organizationId ?? null };
}

/** Authorizes the API call before the provider request runs outside a DB tx. */
export async function runAuthorizeNativeSubscriptionClaimWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
): Promise<void> {
  await withOrganizationAdminTransaction(
    db,
    { organizationId, userId: sessionUserId },
    async (tx) => {
      const target = await lockBilling(tx, organizationId);
      if (await isOperatorOrganization(tx, organizationId)) {
        throw new OrganizationManagerError(
          OPERATOR_ORGANIZATION_BILLING_REASON,
          409,
        );
      }
      const isAuthorizedRestoreTarget =
        target.nativeRestoreUserId === sessionUserId ||
        (await isPurgedPersonalOrganizationReplacement(
          tx,
          sessionUserId,
          organizationId,
        ));
      if (!isAuthorizedRestoreTarget) {
        throw new OrganizationManagerError(
          "Native subscription restore requires a fresh restore organization",
          409,
        );
      }
    },
  );
}

/** A transfer webhook arrived before the signed-in claim established intent. */
export class NativeSubscriptionTransferAwaitingClaimError extends Error {}

function targetOwnsNativeSubscription(input: {
  readonly appUserId: string;
  readonly subscription: ActiveNativeSubscription;
  readonly target: Awaited<ReturnType<typeof lockBilling>>;
}): boolean {
  return (
    input.target.provider === "revenuecat" &&
    input.target.providerCustomerId === input.appUserId &&
    input.target.providerProductId === input.subscription.productId &&
    input.target.providerSubscriptionId === input.subscription.subscriptionId &&
    input.target.status === "active"
  );
}

async function authorizeNativeSubscriptionClaimTarget(input: {
  readonly appUserId: string;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly requireExistingBinding: boolean;
  readonly requireRestoreIntent: boolean;
  readonly requireSessionAccess: boolean;
  readonly subscription: ActiveNativeSubscription;
}): Promise<{
  readonly alreadyOwned: boolean;
  readonly target: Awaited<ReturnType<typeof lockBilling>>;
}> {
  if (input.requireSessionAccess) {
    await requireDirectOrganizationAccess({
      executor: input.executor,
      organizationId: input.organizationId,
      requireAdmin: true,
      userId: input.appUserId,
    });
  }
  const target = await lockBilling(input.executor, input.organizationId);
  if (await isOperatorOrganization(input.executor, input.organizationId)) {
    throw new OrganizationManagerError(
      OPERATOR_ORGANIZATION_BILLING_REASON,
      409,
    );
  }
  if (target.status === "deleting" || target.status === "purged") {
    throw new OrganizationManagerError(
      "Organization purge is terminal; provision a replacement organization",
      409,
    );
  }
  const alreadyOwned = targetOwnsNativeSubscription({
    appUserId: input.appUserId,
    subscription: input.subscription,
    target,
  });
  if (input.requireExistingBinding && !alreadyOwned) {
    throw new NativeSubscriptionTransferAwaitingClaimError();
  }
  if (input.requireRestoreIntent) {
    const isAuthorizedRestoreTarget =
      target.nativeRestoreUserId === input.appUserId ||
      (await isPurgedPersonalOrganizationReplacement(
        input.executor,
        input.appUserId,
        input.organizationId,
      ));
    if (
      !isAuthorizedRestoreTarget ||
      (target.nativeRestoreClaimedAt !== null && !alreadyOwned)
    ) {
      throw new OrganizationManagerError(
        "Native subscription restore requires a fresh restore organization",
        409,
      );
    }
  }
  return { alreadyOwned, target };
}

/** Revalidates policy and atomically moves a verified native subscription. */
export async function runClaimNativeSubscriptionWorkflow(input: {
  readonly appUserId: string;
  readonly auditEvent?: {
    readonly eventId: string;
    readonly eventTimestamp: Date;
  };
  readonly db: ApiDatabase;
  readonly now?: Date;
  readonly organizationId: string;
  readonly recordAlreadyOwnedAudit?: boolean;
  readonly requireExistingBinding?: boolean;
  readonly requireRestoreIntent?: boolean;
  readonly requireSessionAccess: boolean;
  readonly sourceId: string;
  readonly subscription: ActiveNativeSubscription;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}): Promise<{
  readonly duplicate: boolean;
  readonly sourceOrganizationId: string | null;
}> {
  return input.db.transaction(async (tx) => {
    const { alreadyOwned, target } =
      await authorizeNativeSubscriptionClaimTarget({
        appUserId: input.appUserId,
        executor: tx,
        organizationId: input.organizationId,
        requireExistingBinding: input.requireExistingBinding === true,
        requireRestoreIntent: input.requireRestoreIntent === true,
        requireSessionAccess: input.requireSessionAccess,
        subscription: input.subscription,
      });
    const now = input.now ?? new Date();
    const { deleteExpiredStripeBinding } = await assertNativeClaimEligibility({
      appUserId: input.appUserId,
      executor: tx,
      now,
      productId: input.subscription.productId,
      store: input.subscription.store,
      subscriptionId: input.subscription.subscriptionId,
      target,
      verifiedReplacement: input.verifiedReplacement,
    });
    if (input.recordAlreadyOwnedAudit === false && alreadyOwned) {
      return { duplicate: true, sourceOrganizationId: null };
    }
    if (input.auditEvent) {
      const [claimed] = await tx
        .insert(revenuecatWebhookEvents)
        .values({
          appUserId: input.appUserId,
          eventId: input.auditEvent.eventId,
          eventTimestamp: input.auditEvent.eventTimestamp,
          eventType: "TRANSFER",
          expirationAt: input.subscription.currentPeriodEndsAt,
          organizationId: input.organizationId,
          outcome: "applied",
          productId: input.subscription.productId,
          store: input.subscription.store.toUpperCase(),
          purchasedAt: input.subscription.currentPeriodStartsAt,
          transactionId: input.subscription.subscriptionId,
          originalTransactionId: input.subscription.subscriptionId,
        })
        .onConflictDoNothing({ target: revenuecatWebhookEvents.eventId })
        .returning({ id: revenuecatWebhookEvents.id });
      if (!claimed) {
        return { duplicate: true, sourceOrganizationId: null };
      }
    }
    const applied = await applyNativeSubscriptionClaim({
      appUserId: input.appUserId,
      deleteExpiredStripeBinding,
      executor: tx,
      now,
      organizationId: input.organizationId,
      sourceId: input.sourceId,
      subscription: input.subscription,
    });
    if (input.requireRestoreIntent) {
      await tx
        .update(organizationBilling)
        .set({ nativeRestoreClaimedAt: now })
        .where(eq(organizationBilling.organizationId, input.organizationId));
    }
    if (input.auditEvent && applied.sourceOrganizationId) {
      await tx
        .update(revenuecatWebhookEvents)
        .set({ sourceOrganizationId: applied.sourceOrganizationId })
        .where(eq(revenuecatWebhookEvents.eventId, input.auditEvent.eventId));
    }
    return { duplicate: false, ...applied };
  });
}
