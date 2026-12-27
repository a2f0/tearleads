import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import {
  cancelDirectStoredSubscription,
  retireCustomerCheckoutsAndCancelOrgSubscriptions,
} from "../../billing/stripeAccountDeletion";
import {
  isStripeCheckoutConfigured,
  type StripeApiDeps,
} from "../../billing/stripeApi";
import { findCustomer } from "../../billing/stripeCustomer";
import {
  cancelSubscriptionAtPeriodEnd,
  findLiveOrgSubscription,
} from "../../billing/stripeSubscriptionManagement";
import {
  AccountDeletionError,
  type AccountDeletionStripeSnapshot,
} from "../../workflows/auth/accountDeletion/types";
import type { cancelStripeSubscription } from "../billing/stripeCheckout";
import type { ApiServiceRuntime } from "../runtime";

export interface PersonalStripeCleanupDeps {
  readonly cancelStripeSubscription?: typeof cancelStripeSubscription;
  readonly stripe?: StripeApiDeps;
}

function throwStripeCancellationFailed(error: unknown): never {
  console.error(
    "Failed to cancel Stripe subscription before account deletion:",
    error,
  );
  throw new AccountDeletionError(
    "Failed to cancel Stripe subscription before deleting account",
    502,
    ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
  );
}

async function resolveStripeCustomerId(input: {
  readonly customerId: string | null;
  readonly organizationId: string;
  readonly searchForCustomer: boolean;
  readonly stripe: StripeApiDeps;
  readonly userId: string;
}): Promise<string | null> {
  if (input.customerId) {
    return input.customerId;
  }
  if (!input.searchForCustomer) {
    return null;
  }
  return findCustomer(
    { organizationId: input.organizationId, userId: input.userId },
    input.stripe,
  );
}

function assertStripeCleanupVerified(input: {
  readonly cancelled: boolean;
  readonly hasUnexpiredStripeCheckout: boolean;
  readonly requiresStripeCheck: boolean;
  readonly retiredCustomerObjects: boolean;
  readonly verifiedDirectTerminal: boolean;
}): void {
  if (input.hasUnexpiredStripeCheckout && !input.retiredCustomerObjects) {
    throw new Error(
      "Pending Stripe checkout could not be resolved on Stripe for retirement",
    );
  }
  if (
    input.requiresStripeCheck &&
    !input.cancelled &&
    !input.verifiedDirectTerminal &&
    !input.retiredCustomerObjects
  ) {
    throw new Error(
      "Expected Stripe billing state could not be verified on Stripe",
    );
  }
}

async function cancelViaSearchFallback(input: {
  readonly alreadyCancelledSubscriptionIds: Set<string>;
  readonly hasRecordedStripeCheckout: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly retiredCustomerObjects: boolean;
  readonly stripe: StripeApiDeps;
}): Promise<{
  readonly cancelled: boolean;
  readonly retiredCustomerObjects: boolean;
}> {
  const live = await findLiveOrgSubscription(
    input.organizationId,
    input.stripe,
  );
  if (!live) {
    return {
      cancelled: false,
      retiredCustomerObjects: input.retiredCustomerObjects,
    };
  }
  await cancelSubscriptionAtPeriodEnd(live.subscriptionId, input.stripe);
  input.alreadyCancelledSubscriptionIds.add(live.subscriptionId);
  let retiredCustomerObjects = input.retiredCustomerObjects;
  if (!retiredCustomerObjects && input.hasRecordedStripeCheckout) {
    await retireCustomerCheckoutsAndCancelOrgSubscriptions(
      {
        alreadyCancelledSubscriptionIds: input.alreadyCancelledSubscriptionIds,
        customerId: live.customerId,
        now: input.now,
        organizationId: input.organizationId,
      },
      input.stripe,
    );
    retiredCustomerObjects = true;
  }
  return { cancelled: true, retiredCustomerObjects };
}

async function runLiveStripeAccountCleanup(input: {
  readonly hasRecordedStripeCheckout: boolean;
  readonly hasUnexpiredStripeCheckout: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly requiresStripeCheck: boolean;
  readonly stripe: StripeApiDeps;
  readonly stripeSnapshot: AccountDeletionStripeSnapshot;
  readonly userId: string;
}): Promise<boolean> {
  const alreadyCancelledSubscriptionIds = new Set<string>();
  let cancelled = false;
  let verifiedDirectTerminal = false;
  let customerId = input.stripeSnapshot.stripeCustomerId;

  // 1. Strongly-consistent direct subscription lookup first (avoids Search lag).
  if (input.stripeSnapshot.stripeSubscriptionId) {
    const direct = await cancelDirectStoredSubscription(
      {
        organizationId: input.organizationId,
        subscriptionId: input.stripeSnapshot.stripeSubscriptionId,
      },
      input.stripe,
    );
    if (direct.cancelled) {
      alreadyCancelledSubscriptionIds.add(
        input.stripeSnapshot.stripeSubscriptionId,
      );
      cancelled = true;
    }
    verifiedDirectTerminal = direct.verifiedTerminal;
    customerId ??= direct.customerId;
  }

  // 2. Strongly-consistent customer session/subscription list (falls back to
  // customer search only when no customerId is persisted yet).
  customerId = await resolveStripeCustomerId({
    customerId,
    organizationId: input.organizationId,
    searchForCustomer:
      input.requiresStripeCheck || input.hasRecordedStripeCheckout,
    stripe: input.stripe,
    userId: input.userId,
  });
  let retiredCustomerObjects = false;
  if (customerId) {
    const retired = await retireCustomerCheckoutsAndCancelOrgSubscriptions(
      {
        alreadyCancelledSubscriptionIds,
        customerId,
        now: input.now,
        organizationId: input.organizationId,
      },
      input.stripe,
    );
    cancelled = cancelled || retired.cancelledSubscription;
    retiredCustomerObjects = true;
  }

  // 3. Fallback Search for any unrecorded live subscription on this org.
  if (!cancelled) {
    const fallback = await cancelViaSearchFallback({
      alreadyCancelledSubscriptionIds,
      hasRecordedStripeCheckout: input.hasRecordedStripeCheckout,
      now: input.now,
      organizationId: input.organizationId,
      retiredCustomerObjects,
      stripe: input.stripe,
    });
    cancelled = fallback.cancelled;
    retiredCustomerObjects = fallback.retiredCustomerObjects;
  }

  // 4. Fail closed when local DB expects active Stripe checkout/billing state
  // that neither direct lookup nor Search could verify. An already-expired
  // checkout with no stored customer/subscription and empty Search resolves.
  assertStripeCleanupVerified({
    cancelled,
    hasUnexpiredStripeCheckout: input.hasUnexpiredStripeCheckout,
    requiresStripeCheck: input.requiresStripeCheck,
    retiredCustomerObjects,
    verifiedDirectTerminal,
  });

  return cancelled;
}

/**
 * Retires open Stripe checkouts and cancels any live Stripe subscription on the
 * user's personal organization BEFORE opening the tombstoning transaction.
 * Fails closed with `502 stripe_cancellation_failed` on any Stripe outage,
 * unresolvable unexpired checkout/binding, or missing configuration when Stripe
 * billing/checkout state may exist.
 */
export async function cancelPersonalStripeBeforeTombstone(input: {
  readonly deps: PersonalStripeCleanupDeps;
  readonly hasRecordedStripeCheckout: boolean;
  readonly hasStripeSeatBinding: boolean;
  readonly hasUnexpiredStripeCheckout: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly runtime: ApiServiceRuntime;
  readonly stripeSnapshot: AccountDeletionStripeSnapshot;
  readonly userId: string;
}): Promise<{ readonly cancelled: boolean; readonly checked: boolean }> {
  const stripe = input.deps.stripe ?? {};
  const requiresStripeCheck =
    input.stripeSnapshot.canCancelDirectly ||
    input.hasUnexpiredStripeCheckout ||
    input.hasStripeSeatBinding;

  if (input.deps.cancelStripeSubscription) {
    if (!requiresStripeCheck) {
      return { cancelled: false, checked: false };
    }
    try {
      const cancelled = await input.deps.cancelStripeSubscription(
        input.runtime,
        input.organizationId,
        input.userId,
        { stripe },
      );
      return { cancelled: cancelled !== null, checked: true };
    } catch (error) {
      throwStripeCancellationFailed(error);
    }
  }

  if (!isStripeCheckoutConfigured(stripe)) {
    if (!requiresStripeCheck) {
      return { cancelled: false, checked: false };
    }
    throw new AccountDeletionError(
      "Stripe cancellation is unavailable; refusing to delete account while billing may remain active",
      502,
      ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
    );
  }

  try {
    const cancelled = await runLiveStripeAccountCleanup({
      hasRecordedStripeCheckout: input.hasRecordedStripeCheckout,
      hasUnexpiredStripeCheckout: input.hasUnexpiredStripeCheckout,
      now: input.now,
      organizationId: input.organizationId,
      requiresStripeCheck,
      stripe,
      stripeSnapshot: input.stripeSnapshot,
      userId: input.userId,
    });
    return { cancelled, checked: true };
  } catch (error) {
    throwStripeCancellationFailed(error);
  }
}
