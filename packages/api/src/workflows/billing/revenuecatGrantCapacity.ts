import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import {
  APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  BOUND_REVENUECAT_PRODUCT_CHANGE_REQUIRED_REASON,
  BOUND_REVENUECAT_TIER_REQUIRED_REASON,
  BOUND_TIER_REUSE_EVENT_TYPES,
  classifyRevenueCatEvent,
  NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON,
  normalizeRevenueCatOptionalString,
  PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
  type RevenueCatBillingTransition,
  UNCONFIGURED_SYNC_BILLING_TIER_REASON,
  UNKNOWN_REVENUECAT_PRODUCT_CHANGE_STORE_REASON,
} from "../../billing/revenuecatWebhook";
import {
  isNativeRevenueCatStore,
  isRecognizedNativeRevenueCatStore,
} from "./revenuecatBuyerPolicy";
import type { LockedBillingIdentity } from "./revenuecatStripeResolution";

const PROMOTIONAL_PRODUCT_PREFIX = "promotional:";
export const PRODUCT_CHANGE_BOUND_SUBSCRIPTION_MISMATCH_REASON =
  "Product change does not match a bound native subscription";

function resolveBoundNativeProduct(productId: string): {
  readonly isPromotional: boolean;
  readonly productId: string;
} {
  const isPromotional = productId.startsWith(PROMOTIONAL_PRODUCT_PREFIX);
  return {
    isPromotional,
    productId: isPromotional
      ? productId.slice(PROMOTIONAL_PRODUCT_PREFIX.length)
      : productId,
  };
}

function classifyBoundLifecycleGrant(input: {
  readonly allowSandboxEvents: boolean;
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly now: Date;
}): RevenueCatBillingTransition {
  const storedProductId =
    input.billing?.provider === "revenuecat" &&
    input.billing.providerCustomerId === input.event.app_user_id
      ? input.billing.providerProductId
      : null;
  if (!storedProductId || !input.billing) {
    return { kind: "ignore", reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON };
  }
  const { isPromotional, productId } =
    resolveBoundNativeProduct(storedProductId);
  const tier = getSyncBillingTierForNativeProduct(productId);
  const pausedWithReleasedSeats =
    input.billing.status === "disabled" && input.billing.seatCount === 0;
  if (
    !tier ||
    (!isPromotional &&
      !pausedWithReleasedSeats &&
      input.billing.seatCount !== tier.seatLimit)
  ) {
    return { kind: "ignore", reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON };
  }
  const boundNativeSeatCount =
    isPromotional && input.billing.seatCount > 0
      ? input.billing.seatCount
      : tier.seatLimit;
  const classified = classifyRevenueCatEvent(input.event, input.now, {
    allowSandboxEvents: input.allowSandboxEvents,
    boundNativeProductId: productId,
    boundNativeSeatCount,
    ...(input.billing.providerSubscriptionId
      ? { boundProviderSubscriptionId: input.billing.providerSubscriptionId }
      : {}),
  });
  return isPromotional && classified.kind === "grant"
    ? {
        ...classified,
        fields: { ...classified.fields, providerProductId: storedProductId },
      }
    : classified;
}

function classifyBoundProductChange(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
}): RevenueCatBillingTransition {
  if (!isNativeRevenueCatStore(input.event.store)) {
    return {
      kind: "ignore",
      reason: NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON,
    };
  }
  if (!isRecognizedNativeRevenueCatStore(input.event.store)) {
    return {
      kind: "ignore",
      reason: UNKNOWN_REVENUECAT_PRODUCT_CHANGE_STORE_REASON,
    };
  }
  const currentTier = getSyncBillingTierForNativeProduct(
    input.billing?.provider === "revenuecat" &&
      input.billing.providerCustomerId === input.event.app_user_id
      ? input.billing.providerProductId
      : null,
  );
  const sourceTier = getSyncBillingTierForNativeProduct(input.event.product_id);
  const originalTransactionId = normalizeRevenueCatOptionalString(
    input.event.original_transaction_id,
  );
  const newProductId = normalizeRevenueCatOptionalString(
    input.event.new_product_id,
  );
  // PRODUCT_CHANGE identifies the bound predecessor. The effective Play event
  // may later carry a replacement token, but this informational marker cannot
  // select an organization without the exact current subscription identity.
  if (
    !input.billing ||
    !currentTier ||
    !sourceTier ||
    input.billing.providerSubscriptionId !== originalTransactionId ||
    input.billing.seatCount !== currentTier.seatLimit
  ) {
    return {
      kind: "ignore",
      reason: PRODUCT_CHANGE_BOUND_SUBSCRIPTION_MISMATCH_REASON,
    };
  }
  if (input.event.store?.toUpperCase() === "PLAY_STORE" && !newProductId) {
    return {
      kind: "ignore",
      reason: PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
    };
  }
  if (input.event.store?.toUpperCase() === "APP_STORE" && !newProductId) {
    return {
      kind: "ignore",
      reason: APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON,
    };
  }
  const destinationTier = getSyncBillingTierForNativeProduct(newProductId);
  if (!destinationTier) {
    return { kind: "ignore", reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON };
  }
  return { kind: "schedule", fields: { status: input.billing.status } };
}

/** Resolves transitions that require the organization's locked provider state. */
export function resolveBoundRevenueCatTransition(input: {
  readonly allowSandboxEvents: boolean;
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly matchedIdentifiers?: readonly string[] | undefined;
  readonly now: Date;
  readonly transition: RevenueCatBillingTransition;
}): RevenueCatBillingTransition {
  let transition = input.transition;
  if (
    transition.kind === "ignore" &&
    transition.reason === BOUND_REVENUECAT_PRODUCT_CHANGE_REQUIRED_REASON
  ) {
    return classifyBoundProductChange(input);
  }
  if (
    transition.kind === "ignore" &&
    transition.reason === BOUND_REVENUECAT_TIER_REQUIRED_REASON
  ) {
    transition = classifyBoundLifecycleGrant({
      allowSandboxEvents: input.allowSandboxEvents,
      billing: input.billing,
      event: input.event,
      now: input.now,
    });
  }
  if (
    transition.kind === "grant" &&
    isRecognizedNativeRevenueCatStore(input.event.store) &&
    !normalizeRevenueCatOptionalString(input.event.original_transaction_id) &&
    input.billing?.provider === "revenuecat" &&
    input.billing.providerCustomerId === input.event.app_user_id &&
    input.billing.providerSubscriptionId
  ) {
    transition = {
      ...transition,
      fields: {
        ...transition.fields,
        providerSubscriptionId: input.billing.providerSubscriptionId,
      },
    };
  }
  return preserveContinuationPeriodBounds({
    billing: input.billing,
    event: input.event,
    matchedIdentifiers: input.matchedIdentifiers,
    now: input.now,
    transition,
  });
}

export function preserveContinuationPeriodBounds(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly matchedIdentifiers?: readonly string[] | undefined;
  readonly now: Date;
  readonly transition: RevenueCatBillingTransition;
}): RevenueCatBillingTransition {
  if (
    input.transition.kind !== "grant" ||
    !BOUND_TIER_REUSE_EVENT_TYPES.has(input.event.type) ||
    !input.billing ||
    input.billing.provider !== "revenuecat" ||
    input.billing.providerCustomerId !== input.event.app_user_id
  ) {
    return input.transition;
  }
  const eventSubId = input.transition.fields.providerSubscriptionId;
  const boundSubId = input.billing.providerSubscriptionId;
  const sameSubscription =
    boundSubId === eventSubId ||
    (eventSubId !== null &&
      input.billing.providerTransactionId === eventSubId) ||
    (boundSubId !== null &&
      eventSubId !== null &&
      input.matchedIdentifiers?.includes(boundSubId) === true &&
      input.matchedIdentifiers.includes(eventSubId));
  if (!sameSubscription) {
    return input.transition;
  }
  const incomingStartsAt = input.transition.fields.currentPeriodStartsAt;
  const startsNewerPeriod =
    incomingStartsAt !== null &&
    ((input.billing.currentPeriodStartsAt !== null &&
      incomingStartsAt.getTime() >
        input.billing.currentPeriodStartsAt.getTime()) ||
      (input.billing.currentPeriodEndsAt !== null &&
        incomingStartsAt.getTime() >=
          input.billing.currentPeriodEndsAt.getTime()));
  const currentPeriodStartsAt =
    incomingStartsAt ?? input.billing.currentPeriodStartsAt;
  const currentPeriodEndsAt =
    input.transition.fields.currentPeriodEndsAt ??
    (startsNewerPeriod ? null : input.billing.currentPeriodEndsAt);
  if (
    currentPeriodEndsAt !== null &&
    currentPeriodEndsAt.getTime() <= input.now.getTime()
  ) {
    return { kind: "ignore", reason: "Grant event period has already expired" };
  }
  return {
    ...input.transition,
    fields: {
      ...input.transition.fields,
      currentPeriodEndsAt,
      currentPeriodStartsAt,
    },
  };
}
