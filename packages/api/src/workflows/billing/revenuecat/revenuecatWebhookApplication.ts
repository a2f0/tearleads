import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  users,
} from "@tearleads/api-shared/schema";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import { releaseZeroCapacityOrganizationSeats } from "../billingQueries";
import { reconcileOrganizationBillingSeats } from "../organizationSeats";
import { isRecognizedNativeRevenueCatStore } from "./revenuecatBuyerPolicy";
import type {
  AppliedRevenueCatTransition,
  RevenueCatWebhookOutcome,
} from "./revenuecatWebhookTypes";

const CLEARED_CHECKOUT_ATTEMPT_FIELDS = {
  checkoutAttemptExpiresAt: null,
  checkoutAttemptId: null,
  checkoutAttemptMode: null,
  checkoutAttemptSeatQuantity: null,
  checkoutAttemptStartedAt: null,
  checkoutAttemptUserId: null,
} as const;

interface PriorRevokedBillingSnapshot {
  readonly currentPeriodEndsAt: Date | null;
  readonly currentPeriodStartsAt: Date | null;
  readonly seatCount: number;
}

async function releaseRevokedOrganizationSeats(input: {
  readonly eventId: string;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly priorBilling: PriorRevokedBillingSnapshot | undefined;
}): Promise<void> {
  const priorSeatCount = input.priorBilling?.seatCount ?? 0;
  await releaseZeroCapacityOrganizationSeats({
    createdAt: input.now,
    executor: input.executor,
    organizationId: input.organizationId,
    releasedAt: input.now,
    ...(priorSeatCount > 0
      ? {
          resetEvent: {
            billingPeriodEndsAt:
              input.priorBilling?.currentPeriodEndsAt ?? null,
            billingPeriodStartsAt:
              input.priorBilling?.currentPeriodStartsAt ?? null,
            quantityDelta: -priorSeatCount,
          },
        }
      : {}),
    sourceId: input.eventId,
    sourceType: "provider_event",
    updatedAt: input.now,
  });
}

export const DELETED_PERSONAL_ORGANIZATION_BILLING_REASON =
  "Personal organization owner account was deleted";

export async function isDeletedPersonalOrganizationOwner(
  executor: DatabaseSession,
  organizationId: string,
): Promise<boolean> {
  const [owner] = await executor
    .select({ deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.defaultOrganizationId, organizationId))
    .limit(1);
  return owner?.deletedAt !== null && owner?.deletedAt !== undefined;
}

export async function applyRevenueCatTransition(input: {
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string;
  readonly preserveStripeBinding: boolean;
  readonly priorBilling?: PriorRevokedBillingSnapshot | undefined;
  readonly skipStripeSeatSync: boolean;
  readonly transition: AppliedRevenueCatTransition;
}): Promise<RevenueCatWebhookOutcome> {
  if (
    await isDeletedPersonalOrganizationOwner(
      input.executor,
      input.organizationId,
    )
  ) {
    return {
      status: "ignored",
      reason: DELETED_PERSONAL_ORGANIZATION_BILLING_REASON,
    };
  }
  // PRODUCT_CHANGE is an accepted pending-state marker, not an effective
  // entitlement mutation. Its durable audit row drives the billing read model;
  // only the later effective store event may alter capacity or paid dates.
  if (input.transition.kind !== "schedule") {
    const clearStripeCheckoutAttempt =
      input.transition.kind === "grant" &&
      input.event.store?.toUpperCase() === "STRIPE";
    await input.executor
      .update(organizationBilling)
      .set({
        ...input.transition.fields,
        ...(clearStripeCheckoutAttempt ? CLEARED_CHECKOUT_ATTEMPT_FIELDS : {}),
        updatedAt: input.now,
      })
      .where(eq(organizationBilling.organizationId, input.organizationId));
  }
  if (
    input.transition.kind === "grant" &&
    isRecognizedNativeRevenueCatStore(input.event.store)
  ) {
    if (input.preserveStripeBinding) {
      // Keep identity for final-event attribution. A null Price quarantines
      // seat sync while the native product controls entitlement and capacity.
      await input.executor
        .update(organizationBillingStripeSeats)
        .set({
          inFlightOperationId: null,
          inFlightTargetCapacity: null,
          leaseExpiresAt: null,
          leaseId: null,
          nextAttemptAt: null,
          priceId: null,
          updatedAt: input.now,
        })
        .where(
          eq(
            organizationBillingStripeSeats.organizationId,
            input.organizationId,
          ),
        );
    } else {
      await input.executor
        .delete(organizationBillingStripeSeats)
        .where(
          eq(
            organizationBillingStripeSeats.organizationId,
            input.organizationId,
          ),
        );
    }
  }
  if (input.transition.kind === "revoke") {
    await releaseRevokedOrganizationSeats({
      eventId: input.event.id,
      executor: input.executor,
      now: input.now,
      organizationId: input.organizationId,
      priorBilling: input.priorBilling,
    });
  }
  if (input.transition.kind === "grant") {
    await reconcileOrganizationBillingSeats({
      executor: input.executor,
      now: input.now,
      organizationId: input.organizationId,
      skipStripeSeatSync: input.skipStripeSeatSync,
      source: {
        sourceId: input.event.id,
        sourceType: "provider_event",
      },
    });
  }
  return {
    status: "applied",
    organizationId: input.organizationId,
    billingStatus: input.transition.fields.status,
  };
}
