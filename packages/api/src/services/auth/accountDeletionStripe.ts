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
  type AccountDeletionStripeTarget,
} from "../../workflows/auth/accountDeletion/types";

export interface AccountStripeCleanupDeps {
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
  readonly now: Date;
  readonly requiresStripeCheck: boolean;
  readonly stripe: StripeApiDeps;
  readonly target: AccountDeletionStripeTarget;
  readonly userId: string;
}): Promise<boolean> {
  const { organizationId, ownsSubscription, snapshot } = input.target;
  const hasRecordedStripeCheckout = snapshot.checkout.kind !== "none";
  const hasUnexpiredStripeCheckout = snapshot.checkout.kind === "pending";
  const alreadyCancelledSubscriptionIds = new Set<string>();
  let cancelled = false;
  let verifiedDirectTerminal = false;
  let customerId = snapshot.stripeCustomerId;

  // 1. Strongly-consistent direct subscription lookup first (avoids Search lag).
  if (snapshot.stripeSubscriptionId) {
    const direct = await cancelDirectStoredSubscription(
      {
        organizationId,
        subscriptionId: snapshot.stripeSubscriptionId,
      },
      input.stripe,
    );
    if (direct.cancelled) {
      alreadyCancelledSubscriptionIds.add(snapshot.stripeSubscriptionId);
      cancelled = true;
    }
    verifiedDirectTerminal = direct.verifiedTerminal;
    customerId ??= direct.customerId;
  }

  // 2. Strongly-consistent customer session/subscription list (falls back to
  // per-(user, org) customer search only when no customerId is persisted yet).
  customerId = await resolveStripeCustomerId({
    customerId,
    organizationId,
    searchForCustomer: input.requiresStripeCheck || hasRecordedStripeCheckout,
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
        organizationId,
      },
      input.stripe,
    );
    cancelled = cancelled || retired.cancelledSubscription;
    retiredCustomerObjects = true;
  }

  // 3. Fallback org-level Search only when this buyer owns the org's
  // subscription so another admin's shared-org subscription is never touched.
  if (!cancelled && ownsSubscription) {
    const fallback = await cancelViaSearchFallback({
      alreadyCancelledSubscriptionIds,
      hasRecordedStripeCheckout,
      now: input.now,
      organizationId,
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
    hasUnexpiredStripeCheckout,
    requiresStripeCheck: input.requiresStripeCheck,
    retiredCustomerObjects,
    verifiedDirectTerminal,
  });

  return cancelled;
}

/**
 * Retires open Stripe checkouts and cancels live Stripe subscriptions across
 * the user's personal organization and any non-blocked shared organizations
 * where the deleting user is the Stripe buyer BEFORE opening the tombstoning
 * transaction. Fails closed with `502 stripe_cancellation_failed` on any Stripe
 * outage, unresolvable unexpired checkout/binding, or missing configuration
 * when Stripe billing/checkout state may exist.
 */
export async function cancelAccountStripeBeforeTombstone(input: {
  readonly deps: AccountStripeCleanupDeps;
  readonly now: Date;
  readonly targets: readonly AccountDeletionStripeTarget[];
  readonly userId: string;
}): Promise<{
  readonly cancelled: boolean;
  readonly checkedOrganizationIds: ReadonlySet<string>;
}> {
  const stripe = input.deps.stripe ?? {};
  const stripeConfigured = isStripeCheckoutConfigured(stripe);
  const checkedOrganizationIds = new Set<string>();
  let cancelledAny = false;

  for (const target of input.targets) {
    const requiresStripeCheck =
      target.snapshot.canCancelDirectly ||
      target.snapshot.checkout.kind === "pending" ||
      target.hasStripeSeatBinding;
    if (!stripeConfigured) {
      if (requiresStripeCheck) {
        throw new AccountDeletionError(
          "Stripe cancellation is unavailable; refusing to delete account while billing may remain active",
          502,
          ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
        );
      }
      continue;
    }
    try {
      const cancelled = await runLiveStripeAccountCleanup({
        now: input.now,
        requiresStripeCheck,
        stripe,
        target,
        userId: input.userId,
      });
      checkedOrganizationIds.add(target.organizationId);
      cancelledAny = cancelledAny || cancelled;
    } catch (error) {
      throwStripeCancellationFailed(error);
    }
  }

  return { cancelled: cancelledAny, checkedOrganizationIds };
}
