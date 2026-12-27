import { expect, test } from "bun:test";
import type { OrganizationNativePurchaseIneligibilityReason } from "@tearleads/validators/response";
import { IOS_BILLING_NOTICES, ORG_MANAGER_LABELS } from "../labels";
import {
  NativePurchaseEligibilityError,
  nativePurchaseEligibilityErrorLabel,
  requireNativePurchaseEligibility,
} from "./nativePurchaseEligibility";

test.each([
  [
    "organization_admin_required",
    ORG_MANAGER_LABELS.billingEligibilityAdminRequired,
  ],
  [
    "personal_organization_required",
    ORG_MANAGER_LABELS.billingEligibilityPersonalRequired,
  ],
  ["terminal_organization", ORG_MANAGER_LABELS.billingEligibilityTerminal],
  [
    "stripe_subscription_conflict",
    ORG_MANAGER_LABELS.billingEligibilityStripeConflict,
  ],
  [
    "existing_subscription_conflict",
    ORG_MANAGER_LABELS.billingEligibilityExistingSubscription,
  ],
  [
    "native_subscription_buyer_mismatch",
    ORG_MANAGER_LABELS.billingEligibilityBuyerMismatch,
  ],
] as const)("maps %s to actionable purchase guidance", (reason, label) => {
  expect(
    nativePurchaseEligibilityErrorLabel(
      new NativePurchaseEligibilityError(
        reason as OrganizationNativePurchaseIneligibilityReason,
      ),
    ),
  ).toBe(label);
});

test("fails closed when the eligibility response is unavailable", async () => {
  const error = await requireNativePurchaseEligibility(
    () => Promise.resolve(null),
    "test_store",
  ).catch((reason: unknown) => reason);
  expect(nativePurchaseEligibilityErrorLabel(error)).toBe(
    ORG_MANAGER_LABELS.billingEligibilityUnavailable,
  );
});

test("omits web wording for stripe_subscription_conflict when external purchase copy is hidden", () => {
  const label = nativePurchaseEligibilityErrorLabel(
    new NativePurchaseEligibilityError("stripe_subscription_conflict"),
    { hideExternalPurchaseCopy: true },
  );
  expect(label).toBe(IOS_BILLING_NOTICES.stripeConflict);
  expect(label).not.toMatch(/web|browser/i);
});
