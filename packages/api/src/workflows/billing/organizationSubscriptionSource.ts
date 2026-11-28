import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingProvider,
  type OrganizationBillingStatus,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { OrganizationBillingSubscriptionSource } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import type { StripeApiDeps } from "../../billing/stripeApi";
import { getSyncBillingTierForStripePrice } from "../../billing/stripeHttp";
import {
  hasActiveStripeBinding,
  hasAppliedStripeExpiration,
  hasStripeBindingIdentity,
} from "./stripeBindingPolicy";

/** Closed classification of an organization's durable Stripe seat row. */
export type StripeBindingOwnershipState =
  | "none"
  | "active"
  | "quarantined_live"
  | "quarantined_expired";

interface OrganizationSubscriptionOwnership {
  /** Our API may cancel the subscription through Stripe from any surface. */
  readonly canCancelDirectly: boolean;
  readonly subscriptionSource: OrganizationBillingSubscriptionSource | null;
}

/** Classifies a durable Stripe seat row into one non-contradictory state. */
export async function resolveStripeBindingOwnershipState(input: {
  readonly billingStatus: OrganizationBillingStatus;
  readonly binding:
    | {
        readonly priceId: string | null;
        readonly subscriptionId: string | null;
        readonly subscriptionItemId: string | null;
      }
    | undefined;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<StripeBindingOwnershipState> {
  if (!hasStripeBindingIdentity(input.binding)) {
    return "none";
  }
  if (hasActiveStripeBinding(input.binding)) {
    return "active";
  }
  const expired = await hasAppliedStripeExpiration({
    billingStatus: input.billingStatus,
    binding: input.binding,
    executor: input.executor,
    organizationId: input.organizationId,
  });
  return expired ? "quarantined_expired" : "quarantined_live";
}

/**
 * Which purchase system owns an organization's subscription, and whether the
 * Stripe cancellation endpoint applies to it. Derived from persisted status and
 * the classified Stripe binding state so callers never disagree on ownership.
 */
export function resolveOrganizationSubscriptionOwnership(input: {
  readonly provider: OrganizationBillingProvider | null;
  readonly providerCustomerId: string | null;
  readonly providerProductId: string | null;
  readonly status: OrganizationBillingStatus;
  readonly stripe?: StripeApiDeps;
  readonly stripeBinding: StripeBindingOwnershipState;
}): OrganizationSubscriptionOwnership {
  const hasProviderSubscription = input.provider === "revenuecat";
  const stripeTier = hasProviderSubscription
    ? getSyncBillingTierForStripePrice(input.providerProductId, input.stripe)
    : null;
  const nativeTier = hasProviderSubscription
    ? getSyncBillingTierForNativeProduct(input.providerProductId)
    : null;
  const statusCanBill =
    input.status === "active" || input.status === "trialing";
  const hasActiveStripeSubscription = input.stripeBinding === "active";
  const canCancelQuarantinedStripe =
    input.stripeBinding === "quarantined_live" &&
    (statusCanBill || input.status === "disabled");
  if (nativeTier !== null && !hasActiveStripeSubscription) {
    return {
      canCancelDirectly: canCancelQuarantinedStripe,
      subscriptionSource: "native",
    };
  }
  const hasLiveStripeIdentity =
    hasActiveStripeSubscription || stripeTier !== null;
  if (hasLiveStripeIdentity && statusCanBill) {
    return { canCancelDirectly: true, subscriptionSource: "stripe" };
  }
  if (
    !hasLiveStripeIdentity &&
    hasProviderSubscription &&
    input.providerCustomerId
  ) {
    return {
      canCancelDirectly: canCancelQuarantinedStripe,
      subscriptionSource: "native",
    };
  }
  if (canCancelQuarantinedStripe) {
    return { canCancelDirectly: true, subscriptionSource: "stripe" };
  }
  return { canCancelDirectly: false, subscriptionSource: null };
}

/**
 * Resolves the owner of an organization's subscription inside an open
 * transaction, from its persisted billing row and Stripe binding.
 */
export async function resolveOrganizationSubscriptionOwnershipInTransaction(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly persisted: {
    readonly provider: OrganizationBillingProvider | null;
    readonly providerCustomerId: string | null;
    readonly providerProductId: string | null;
    readonly status: OrganizationBillingStatus;
  };
  readonly stripe?: StripeApiDeps;
}): Promise<OrganizationSubscriptionOwnership> {
  const [binding] = await input.executor
    .select({
      priceId: organizationBillingStripeSeats.priceId,
      subscriptionId: organizationBillingStripeSeats.subscriptionId,
      subscriptionItemId: organizationBillingStripeSeats.subscriptionItemId,
    })
    .from(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, input.organizationId),
    )
    .limit(1);
  const stripeBinding = await resolveStripeBindingOwnershipState({
    billingStatus: input.persisted.status,
    binding,
    executor: input.executor,
    organizationId: input.organizationId,
  });
  return resolveOrganizationSubscriptionOwnership({
    provider: input.persisted.provider,
    providerCustomerId: input.persisted.providerCustomerId,
    providerProductId: input.persisted.providerProductId,
    status: input.persisted.status,
    ...(input.stripe ? { stripe: input.stripe } : {}),
    stripeBinding,
  });
}
