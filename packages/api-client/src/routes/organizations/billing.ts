import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import {
  claimNativeOrganizationSubscriptionOperation,
  getOrganizationNativePurchaseEligibilityOperation,
} from "@tearleads/validators/operation";
import { pathSegment } from "../path";

export type OrganizationBillingPath =
  `/organizations/{organizationId}${string}`;

// Billing clients historically encoded arbitrary organization ids and returned
// request results for them. Keep that behavior while deriving the path template
// from the canonical operation contracts.
export function organizationBillingPath(
  operation: { readonly path: OrganizationBillingPath },
  organizationId: string,
) {
  return operation.path.replace(
    "{organizationId}",
    pathSegment(organizationId),
  );
}

export const nativeEligibilityPath = (
  organizationId: string,
  store: NativeSubscriptionStore,
) =>
  `${organizationBillingPath(
    getOrganizationNativePurchaseEligibilityOperation,
    organizationId,
  )}?store=${pathSegment(store)}`;

export const nativeSubscriptionClaimPath = (
  organizationId: string,
  store: NativeSubscriptionStore,
) =>
  organizationBillingPath(
    claimNativeOrganizationSubscriptionOperation,
    organizationId,
  ).replace("{store}", pathSegment(store));
