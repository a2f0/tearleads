import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { retireCustomerCheckoutsAndCancelOrgSubscriptions } from "../../billing/stripeAccountDeletion";
import {
  isStripeCheckoutConfigured,
  type StripeApiDeps,
} from "../../billing/stripeApi";
import { findCustomer } from "../../billing/stripeCustomer";
import {
  cancelSubscriptionAtPeriodEnd,
  findLiveOrgSubscription,
} from "../../billing/stripeSubscriptionManagement";
import { AccountDeletionError } from "../../workflows/auth/accountDeletion/types";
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

async function runLiveStripeAccountCleanup(input: {
  readonly hasPendingStripeCheckout: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly stripe: StripeApiDeps;
  readonly userId: string;
}): Promise<boolean> {
  let cancelled = false;
  if (input.hasPendingStripeCheckout) {
    const customerId = await findCustomer(
      { organizationId: input.organizationId, userId: input.userId },
      input.stripe,
    );
    if (customerId) {
      const retired = await retireCustomerCheckoutsAndCancelOrgSubscriptions(
        {
          customerId,
          now: input.now,
          organizationId: input.organizationId,
        },
        input.stripe,
      );
      cancelled = retired.cancelledSubscription;
    }
  }
  if (!cancelled) {
    const live = await findLiveOrgSubscription(
      input.organizationId,
      input.stripe,
    );
    if (live) {
      await cancelSubscriptionAtPeriodEnd(live.subscriptionId, input.stripe);
      cancelled = true;
    }
  }
  return cancelled;
}

/**
 * Retires open Stripe checkouts and cancels any live Stripe subscription on the
 * user's personal organization BEFORE opening the tombstoning transaction.
 * Fails closed with `502 stripe_cancellation_failed` on any Stripe outage or
 * missing configuration when Stripe billing/checkout state may exist.
 */
export async function cancelPersonalStripeBeforeTombstone(input: {
  readonly canCancelDirectly: boolean;
  readonly deps: PersonalStripeCleanupDeps;
  readonly hasPendingStripeCheckout: boolean;
  readonly hasStripeSeatBinding: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<{ readonly cancelled: boolean; readonly checked: boolean }> {
  const stripe = input.deps.stripe ?? {};
  const requiresStripeCheck =
    input.canCancelDirectly ||
    input.hasPendingStripeCheckout ||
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
      hasPendingStripeCheckout: input.hasPendingStripeCheckout,
      now: input.now,
      organizationId: input.organizationId,
      stripe,
      userId: input.userId,
    });
    return { cancelled, checked: true };
  } catch (error) {
    throwStripeCancellationFailed(error);
  }
}
