import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import type {
  OrganizationNativePurchaseEligibilityResponse,
  OrganizationNativePurchaseIneligibilityReason,
} from "@tearleads/validators/response";
import {
  getOrgManagerExternalPurchaseNotice,
  ORG_MANAGER_LABELS,
} from "../labels";

export type CheckNativePurchaseEligibility = (
  store: NativeSubscriptionStore,
) => Promise<OrganizationNativePurchaseEligibilityResponse | null>;

type EligibilityFailure =
  OrganizationNativePurchaseIneligibilityReason | "unavailable";

export class NativePurchaseEligibilityError extends Error {
  readonly reason: EligibilityFailure;

  constructor(reason: EligibilityFailure, options?: ErrorOptions) {
    super(`Native purchase is ineligible: ${reason}`, options);
    this.name = "NativePurchaseEligibilityError";
    this.reason = reason;
  }
}

export async function requireNativePurchaseEligibility(
  check: CheckNativePurchaseEligibility,
  store: NativeSubscriptionStore,
): Promise<void> {
  let result: OrganizationNativePurchaseEligibilityResponse | null;
  try {
    result = await check(store);
  } catch (cause) {
    throw new NativePurchaseEligibilityError("unavailable", { cause });
  }
  if (!result) {
    throw new NativePurchaseEligibilityError("unavailable");
  }
  if (!result.eligible) {
    throw new NativePurchaseEligibilityError(result.reason);
  }
}

const ELIGIBILITY_LABELS: Record<EligibilityFailure, string> = {
  existing_subscription_conflict:
    ORG_MANAGER_LABELS.billingEligibilityExistingSubscription,
  native_subscription_buyer_mismatch:
    ORG_MANAGER_LABELS.billingEligibilityBuyerMismatch,
  organization_admin_required:
    ORG_MANAGER_LABELS.billingEligibilityAdminRequired,
  personal_organization_required:
    ORG_MANAGER_LABELS.billingEligibilityPersonalRequired,
  stripe_subscription_conflict:
    ORG_MANAGER_LABELS.billingEligibilityStripeConflict,
  terminal_organization: ORG_MANAGER_LABELS.billingEligibilityTerminal,
  unavailable: ORG_MANAGER_LABELS.billingEligibilityUnavailable,
};

export function nativePurchaseEligibilityErrorLabel(
  error: unknown,
  options?: { readonly hideExternalPurchaseCopy?: boolean },
): string | null {
  if (!(error instanceof NativePurchaseEligibilityError)) return null;
  if (error.reason === "stripe_subscription_conflict") {
    return getOrgManagerExternalPurchaseNotice(
      "stripeConflict",
      options?.hideExternalPurchaseCopy ?? false,
    );
  }
  return ELIGIBILITY_LABELS[error.reason];
}
