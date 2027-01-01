import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import {
  getSyncBillingTierForNativeProduct,
  type NativeSubscriptionStore,
} from "@tearleads/validators/billing";
import type {
  OrganizationBillingStatus,
  OrganizationNativePurchaseEligibilityResponse,
  OrganizationNativePurchaseIneligibilityReason,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { allowsRevenueCatSandboxEvents } from "../../billing/revenueCatConfig";
import { requireDirectOrganizationAccess } from "../organizations/access";
import { OrganizationManagerError } from "../organizations/errors";
import {
  BILLING_PROVIDER_IDENTITY_COLUMNS,
  resolveNativeStripeBindingState,
} from "./billingQueries";
import {
  resolvePersistedNativeSubscriptionStore,
  revenueCatStoreForNativeStore,
} from "./nativeSubscriptionIdentity";
import { isBuyerPersonalOrPurgedReplacementOrganization } from "./personalOrganizationTarget";
import { isOrganizationPurgeDue } from "./purge/organizationPurgeCandidates";

interface NativePurchasePolicyInput {
  readonly billing: {
    readonly provider: "revenuecat" | null;
    readonly providerCustomerId: string | null;
    readonly providerProductId: string | null;
    readonly providerSubscriptionId: string | null;
    readonly providerTransactionId: string | null;
    readonly status: OrganizationBillingStatus;
  };
  readonly hasActiveStripeCheckoutAttempt: boolean;
  readonly hasExpiredStripeBinding: boolean;
  readonly hasStripeBinding: boolean;
  readonly isOrgAdmin: boolean;
  readonly isPersonalOrganization: boolean;
  readonly isPurgeDue?: boolean;
  readonly persistedNativeStore: string | null;
  readonly sessionUserId: string;
  readonly targetNativeStore: NativeSubscriptionStore;
}

export function blocksNativePurchaseForStripeCheckoutAttempt(input: {
  readonly attemptExpiresAt: Date | null;
  readonly attemptId: string | null;
  readonly now: Date;
}): boolean {
  if (!input.attemptExpiresAt) {
    return input.attemptId !== null;
  }
  return input.attemptExpiresAt > input.now;
}

function ineligible(
  reason: OrganizationNativePurchaseIneligibilityReason,
): OrganizationNativePurchaseEligibilityResponse {
  return { eligible: false, reason };
}

function hasExpiredStripeProviderIdentity(
  input: NativePurchasePolicyInput,
): boolean {
  return Boolean(
    input.hasExpiredStripeBinding &&
      !getSyncBillingTierForNativeProduct(input.billing.providerProductId),
  );
}

/** Pure, provider-neutral policy shared by the transactional preflight. */
export function resolveNativePurchaseEligibility(
  input: NativePurchasePolicyInput,
): OrganizationNativePurchaseEligibilityResponse {
  if (!input.isOrgAdmin) {
    return ineligible("organization_admin_required");
  }
  if (!input.isPersonalOrganization) {
    return ineligible("personal_organization_required");
  }
  if (
    input.billing.status === "deleting" ||
    input.billing.status === "purged" ||
    input.isPurgeDue === true
  ) {
    return ineligible("terminal_organization");
  }
  if (input.hasActiveStripeCheckoutAttempt || input.hasStripeBinding) {
    return ineligible("stripe_subscription_conflict");
  }

  const hasProviderIdentity = Boolean(
    input.billing.provider ||
      input.billing.providerCustomerId ||
      input.billing.providerProductId ||
      input.billing.providerSubscriptionId ||
      input.billing.providerTransactionId,
  );
  if (hasProviderIdentity && !hasExpiredStripeProviderIdentity(input)) {
    return resolveExistingNativeBindingEligibility(input);
  }
  if (input.billing.status === "active") {
    return ineligible("existing_subscription_conflict");
  }

  return { eligible: true, reason: null };
}

/** A live provider identity may only be a native binding this buyer renews. */
function resolveExistingNativeBindingEligibility(
  input: NativePurchasePolicyInput,
): OrganizationNativePurchaseEligibilityResponse {
  const isCompleteNativeBinding = Boolean(
    input.billing.provider === "revenuecat" &&
      input.billing.providerSubscriptionId &&
      getSyncBillingTierForNativeProduct(input.billing.providerProductId),
  );
  if (!isCompleteNativeBinding) {
    return ineligible("existing_subscription_conflict");
  }
  if (input.billing.providerCustomerId !== input.sessionUserId) {
    return ineligible("native_subscription_buyer_mismatch");
  }
  if (
    (input.billing.status === "active" ||
      input.billing.status === "trialing") &&
    input.persistedNativeStore !==
      revenueCatStoreForNativeStore(input.targetNativeStore)
  ) {
    return ineligible("existing_subscription_conflict");
  }
  return { eligible: true, reason: null };
}

/** Evaluates native purchase/claim policy against an already-loaded billing row. */
export async function evaluateNativePurchaseEligibilityInTransaction(input: {
  readonly billing: NativePurchasePolicyInput["billing"] & {
    readonly checkoutAttemptExpiresAt: Date | null;
    readonly checkoutAttemptId: string | null;
  };
  readonly executor: DatabaseSession;
  readonly isOrgAdmin: boolean;
  readonly isPersonalOrganization: boolean;
  readonly isPurgeDue?: boolean;
  readonly now: Date;
  readonly organizationId: string;
  readonly sessionUserId: string;
  readonly targetNativeStore: NativeSubscriptionStore;
}): Promise<{
  readonly eligibility: OrganizationNativePurchaseEligibilityResponse;
  readonly hasActiveStripeCheckoutAttempt: boolean;
  readonly hasExpiredStripeBinding: boolean;
}> {
  const hasActiveStripeCheckoutAttempt =
    blocksNativePurchaseForStripeCheckoutAttempt({
      attemptExpiresAt: input.billing.checkoutAttemptExpiresAt,
      attemptId: input.billing.checkoutAttemptId,
      now: input.now,
    });
  const { hasExpiredStripeBinding, hasLiveStripeBinding } =
    await resolveNativeStripeBindingState({
      billingStatus: input.billing.status,
      executor: input.executor,
      organizationId: input.organizationId,
    });
  const eligibility = resolveNativePurchaseEligibility({
    billing: input.billing,
    hasActiveStripeCheckoutAttempt,
    hasExpiredStripeBinding,
    hasStripeBinding: hasLiveStripeBinding,
    isOrgAdmin: input.isOrgAdmin,
    isPersonalOrganization: input.isPersonalOrganization,
    ...(input.isPurgeDue !== undefined ? { isPurgeDue: input.isPurgeDue } : {}),
    persistedNativeStore: await resolvePersistedNativeSubscriptionStore({
      billing: input.billing,
      executor: input.executor,
      organizationId: input.organizationId,
    }),
    sessionUserId: input.sessionUserId,
    targetNativeStore: input.targetNativeStore,
  });
  return {
    eligibility,
    hasActiveStripeCheckoutAttempt,
    hasExpiredStripeBinding,
  };
}

/** Reads current server policy immediately before the client opens the store. */
export async function runNativePurchaseEligibilityWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
  targetNativeStore: NativeSubscriptionStore,
  deps: { readonly env?: NodeJS.ProcessEnv; readonly now?: Date } = {},
): Promise<OrganizationNativePurchaseEligibilityResponse> {
  if (
    targetNativeStore === "test_store" &&
    !allowsRevenueCatSandboxEvents(deps.env ?? process.env)
  ) {
    throw new OrganizationManagerError(
      "Test Store purchases are not enabled on this tier",
      403,
    );
  }
  const now = deps.now ?? new Date();
  return db.transaction(async (tx) => {
    const access = await requireDirectOrganizationAccess({
      executor: tx,
      organizationId,
      userId: sessionUserId,
    });
    const isPersonalOrganization =
      await isBuyerPersonalOrPurgedReplacementOrganization(
        tx,
        sessionUserId,
        organizationId,
      );
    const [billing] = await tx
      .select({
        ...BILLING_PROVIDER_IDENTITY_COLUMNS,
        purgeAfter: organizationBilling.purgeAfter,
      })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId))
      .limit(1);
    if (!billing) {
      throw new OrganizationManagerError("Organization billing not found", 404);
    }
    const { eligibility } =
      await evaluateNativePurchaseEligibilityInTransaction({
        billing,
        executor: tx,
        isOrgAdmin: access.isOrgAdmin,
        isPersonalOrganization,
        isPurgeDue: isOrganizationPurgeDue(billing, now),
        now,
        organizationId,
        sessionUserId,
        targetNativeStore,
      });
    return eligibility;
  });
}
