import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import {
  getSyncBillingTierForNativeProduct,
  getSyncBillingTierForSeatCount,
} from "@tearleads/validators/billing";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { and, eq, gt, ne } from "drizzle-orm";
import {
  classifyRevenueCatEvent,
  normalizeRevenueCatOptionalString,
  type RevenueCatBillingTransition,
} from "../../billing/revenuecatWebhook";
import {
  isOperatorOrganization,
  OPERATOR_ORGANIZATION_BILLING_REASON,
} from "./operatorOrganizationBilling";
import { resolveRevenueCatBuyerIgnoredReason } from "./revenuecatBuyerPolicy";
import { preserveContinuationPeriodBounds } from "./revenuecatGrantCapacity";
import type { VerifiedPlayReplacement } from "./revenuecatPlayReplacement";
import type {
  ImmutableStripeStoreOrgResolution,
  LockedBillingIdentity,
} from "./revenuecatStripeResolution";
import {
  DELETED_PERSONAL_ORGANIZATION_BILLING_REASON,
  isDeletedPersonalOrganizationOwner,
} from "./revenuecatWebhookApplication";

export const SUPERSEDED_STRIPE_EVENT_REASON =
  "Stripe event does not own the current native entitlement";

export const UNRESOLVED_STRIPE_TIER_REASON =
  "Stripe subscription tier could not be resolved";

export const TERMINAL_ORGANIZATION_BILLING_REASON =
  "Organization purge is terminal; provision a replacement organization";

const REUSABLE_STRIPE_TIER_EVENT_TYPES = new Set([
  "RENEWAL",
  "SUBSCRIPTION_EXTENDED",
  "UNCANCELLATION",
]);

/** Locks the billing identity that all provider-policy decisions depend on. */
export async function lockRevenueCatBillingIdentity(
  executor: DatabaseSession,
  organizationId: string,
): Promise<LockedBillingIdentity | undefined> {
  const query = executor
    .select({
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      checkoutAttemptId: organizationBilling.checkoutAttemptId,
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      providerTransactionId: organizationBilling.providerTransactionId,
      seatCount: organizationBilling.seatCount,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .limit(1);
  const [row] = await query.for("update");
  return row;
}

async function hasNewerAppliedEvent(
  executor: DatabaseSession,
  organizationId: string,
  event: RevenueCatWebhookEvent,
): Promise<boolean> {
  const [newer] = await executor
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(
      and(
        eq(revenuecatWebhookEvents.organizationId, organizationId),
        eq(revenuecatWebhookEvents.outcome, "applied"),
        // PRODUCT_CHANGE is informational and may be timestamped after the
        // effective store event, so it cannot make lifecycle events stale.
        ne(revenuecatWebhookEvents.eventType, "PRODUCT_CHANGE"),
        gt(
          revenuecatWebhookEvents.eventTimestamp,
          new Date(event.event_timestamp_ms),
        ),
      ),
    )
    .limit(1);
  return newer !== undefined;
}

/** Whether an attributed Stripe lifecycle event has lost provider ownership. */
export function isStripeEventSupersededByNative(
  billing: LockedBillingIdentity | undefined,
  resolution: ImmutableStripeStoreOrgResolution,
): boolean {
  if (resolution.kind !== "resolved") return false;
  if (
    billing?.status === "active" &&
    getSyncBillingTierForNativeProduct(billing.providerProductId) !== null
  ) {
    return true;
  }
  return (
    resolution.source === "durable" &&
    resolution.priceId === null &&
    billing?.status === "disabled"
  );
}

/**
 * Safely keeps a known subscription alive after its configured Price rotates.
 * A new purchase or changed identity still fails closed; only lifecycle events
 * that exactly match the locked, previously applied Stripe binding may reuse
 * its already licensed fixed-tier capacity (including from the durable Stripe
 * seat row when a prior revoke reset `organization_billing.seat_count` to 0).
 */
async function resolveLockedStripeTierFallback(input: {
  readonly allowSandboxEvents: boolean;
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly resolution: Extract<
    ImmutableStripeStoreOrgResolution,
    { kind: "resolved" }
  >;
}): Promise<RevenueCatBillingTransition | null> {
  const { billing } = input;
  if (
    billing?.provider !== "revenuecat" ||
    billing.providerCustomerId !== input.event.app_user_id ||
    billing.providerProductId === null ||
    billing.providerProductId !== input.resolution.priceId ||
    billing.providerSubscriptionId === null ||
    !input.resolution.boundIdentifiers.includes(
      billing.providerSubscriptionId,
    ) ||
    !REUSABLE_STRIPE_TIER_EVENT_TYPES.has(input.event.type)
  ) {
    return null;
  }
  let fallbackSeatCount: number | null = getSyncBillingTierForSeatCount(
    billing.seatCount,
  )
    ? billing.seatCount
    : null;
  if (
    fallbackSeatCount === null &&
    billing.status === "disabled" &&
    billing.seatCount === 0
  ) {
    const [seats] = await input.executor
      .select({
        appliedPaidCapacity: organizationBillingStripeSeats.appliedPaidCapacity,
        priceId: organizationBillingStripeSeats.priceId,
      })
      .from(organizationBillingStripeSeats)
      .where(
        eq(
          organizationBillingStripeSeats.organizationId,
          input.resolution.organizationId,
        ),
      )
      .limit(1);
    if (
      seats &&
      seats.priceId === billing.providerProductId &&
      getSyncBillingTierForSeatCount(seats.appliedPaidCapacity)
    ) {
      fallbackSeatCount = seats.appliedPaidCapacity;
    }
  }
  if (fallbackSeatCount === null) {
    return null;
  }
  const classified = classifyRevenueCatEvent(input.event, input.now, {
    allowSandboxEvents: input.allowSandboxEvents,
    stripePriceId: billing.providerProductId,
    stripeSeatCount: fallbackSeatCount,
  });
  return preserveContinuationPeriodBounds({
    billing,
    event: input.event,
    matchedIdentifiers: input.resolution.boundIdentifiers,
    now: input.now,
    transition: classified,
  });
}

type LockedStripeTierFallbackOutcome =
  | {
      readonly kind: "grant";
      readonly transition: RevenueCatBillingTransition;
      readonly warning: string;
    }
  | {
      readonly kind: "ignore";
      readonly transition: RevenueCatBillingTransition;
      readonly reason: string;
    }
  | { readonly kind: "retry" };

export async function resolveStripeTierFallbackOutcome(input: {
  readonly allowSandboxEvents: boolean;
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly resolution: Extract<
    ImmutableStripeStoreOrgResolution,
    { kind: "resolved" }
  >;
}): Promise<LockedStripeTierFallbackOutcome> {
  const fallback = await resolveLockedStripeTierFallback(input);
  if (fallback?.kind === "ignore") {
    return { kind: "ignore", reason: fallback.reason, transition: fallback };
  }
  if (fallback?.kind !== "grant") {
    return { kind: "retry" };
  }
  return {
    kind: "grant",
    transition: fallback,
    warning: `${UNRESOLVED_STRIPE_TIER_REASON}; preserving the locked billing tier`,
  };
}

const PROMOTIONAL_PRODUCT_PREFIX = "promotional:";

function matchesBoundPromotionalEntitlement(
  billing: LockedBillingIdentity,
  event: RevenueCatWebhookEvent,
): boolean {
  if (
    billing.provider !== "revenuecat" ||
    billing.providerCustomerId !== event.app_user_id ||
    !billing.providerProductId?.startsWith(PROMOTIONAL_PRODUCT_PREFIX)
  ) {
    return false;
  }
  const eventSubId = normalizeRevenueCatOptionalString(
    event.original_transaction_id,
  );
  if (billing.providerSubscriptionId !== eventSubId) {
    return false;
  }
  const eventProductId = normalizeRevenueCatOptionalString(event.product_id);
  return (
    eventProductId === null ||
    billing.providerProductId ===
      `${PROMOTIONAL_PRODUCT_PREFIX}${eventProductId}`
  );
}

/** Returns the read-only reason an attributed event should not be applied. */
export async function resolveRevenueCatIgnoredReason(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly organizationId: string | null;
  readonly transition: RevenueCatBillingTransition;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}): Promise<string | null> {
  if (input.transition.kind === "ignore") {
    return input.transition.reason;
  }
  if (input.organizationId === null) {
    return "Event carried no organization id";
  }
  if (!input.billing) {
    return "Unknown organization";
  }
  if (
    input.billing.status === "deleting" ||
    input.billing.status === "purged"
  ) {
    return TERMINAL_ORGANIZATION_BILLING_REASON;
  }
  if (await isOperatorOrganization(input.executor, input.organizationId)) {
    return OPERATOR_ORGANIZATION_BILLING_REASON;
  }
  if (
    input.transition.kind === "revoke" &&
    input.event.store?.toUpperCase() === "PROMOTIONAL" &&
    !matchesBoundPromotionalEntitlement(input.billing, input.event)
  ) {
    return "Promotional revoke does not match a bound promotional entitlement";
  }
  if (
    input.transition.kind === "grant" ||
    input.transition.kind === "schedule"
  ) {
    if (
      await isDeletedPersonalOrganizationOwner(
        input.executor,
        input.organizationId,
      )
    ) {
      return DELETED_PERSONAL_ORGANIZATION_BILLING_REASON;
    }
    const buyerIgnoredReason = await resolveRevenueCatBuyerIgnoredReason({
      currentProviderCustomerId: input.billing.providerCustomerId,
      currentProviderProductId: input.billing.providerProductId,
      currentProviderSubscriptionId: input.billing.providerSubscriptionId,
      event: input.event,
      executor: input.executor,
      organizationId: input.organizationId,
      verifiedReplacement: input.verifiedReplacement,
    });
    if (buyerIgnoredReason) {
      return buyerIgnoredReason;
    }
  }
  return (await hasNewerAppliedEvent(
    input.executor,
    input.organizationId,
    input.event,
  ))
    ? "A newer billing event has already been applied"
    : null;
}
