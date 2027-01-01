import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  getSyncBillingTierForNativeProduct,
  type NativeSubscriptionStore,
} from "@tearleads/validators/billing";
import { OrganizationManagerError } from "../organizations/errors";
import {
  evaluateNativePurchaseEligibilityInTransaction,
  type resolveNativePurchaseEligibility,
} from "./nativePurchaseEligibility";
import { hasAcceptedPlayReplacement } from "./nativeSubscriptionIdentity";
import type { VerifiedPlayReplacement } from "./revenuecat/revenuecatPlayReplacement";

type NativeClaimBilling = Parameters<
  typeof resolveNativePurchaseEligibility
>[0]["billing"] & {
  readonly checkoutAttemptExpiresAt: Date | null;
  readonly checkoutAttemptId: string | null;
  readonly organizationId: string;
};

interface NativeClaimEligibilityInput {
  readonly appUserId: string;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly productId: string;
  readonly store: NativeSubscriptionStore;
  readonly subscriptionId: string;
  readonly target: NativeClaimBilling;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}

async function hasConflictingActiveNativeBinding(
  input: NativeClaimEligibilityInput,
): Promise<boolean> {
  if (
    (input.target.status !== "active" && input.target.status !== "trialing") ||
    input.target.providerSubscriptionId === null ||
    input.target.providerSubscriptionId === input.subscriptionId
  ) {
    return false;
  }
  return !(await hasAcceptedPlayReplacement({
    appUserId: input.appUserId,
    currentSubscriptionId: input.target.providerSubscriptionId,
    executor: input.executor,
    organizationId: input.target.organizationId,
    productId: input.productId,
    store: input.store,
    subscriptionId: input.subscriptionId,
    verifiedReplacement: input.verifiedReplacement,
  }));
}

/** Reuses purchase policy against the locked billing row before a claim. */
export async function assertNativeClaimEligibility(
  input: NativeClaimEligibilityInput,
): Promise<{ readonly deleteExpiredStripeBinding: boolean }> {
  const {
    eligibility,
    hasActiveStripeCheckoutAttempt,
    hasExpiredStripeBinding,
  } = await evaluateNativePurchaseEligibilityInTransaction({
    billing: input.target,
    executor: input.executor,
    isOrgAdmin: true,
    isPersonalOrganization: true,
    now: input.now,
    organizationId: input.target.organizationId,
    sessionUserId: input.appUserId,
    targetNativeStore: input.store,
  });
  if (eligibility.eligible) {
    if (await hasConflictingActiveNativeBinding(input)) {
      throw new OrganizationManagerError(
        "The organization already has a different subscription",
        409,
      );
    }
    return { deleteExpiredStripeBinding: hasExpiredStripeBinding };
  }
  if (eligibility.reason === "terminal_organization") {
    throw new OrganizationManagerError(
      "Organization purge is terminal; provision a replacement organization",
      409,
    );
  }
  if (
    eligibility.reason === "stripe_subscription_conflict" &&
    hasActiveStripeCheckoutAttempt
  ) {
    throw new OrganizationManagerError(
      "A web checkout is already in progress for this organization",
      409,
    );
  }
  if (eligibility.reason === "stripe_subscription_conflict") {
    throw new OrganizationManagerError(
      "Cancel the organization's web subscription before moving a native subscription",
      409,
    );
  }
  if (
    input.target.providerSubscriptionId !== null &&
    input.target.providerSubscriptionId !== input.subscriptionId
  ) {
    throw new OrganizationManagerError(
      "The organization already has a different subscription",
      409,
    );
  }
  if (
    input.target.providerProductId !== null &&
    getSyncBillingTierForNativeProduct(input.target.providerProductId) === null
  ) {
    throw new OrganizationManagerError(
      "Cancel the organization's existing subscription before moving a native subscription",
      409,
    );
  }
  throw new OrganizationManagerError(
    `Native subscription claim is ineligible: ${eligibility.reason}`,
    409,
  );
}
