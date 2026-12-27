import { expect, test } from "bun:test";
import {
  getOrgManagerBillingEventLabel,
  getOrgManagerBillingStatusLabel,
  getOrgManagerBillingSubscriptionMoveMessage,
  getOrgManagerEpochLabel,
  getOrgManagerMemberCountLabel,
  getOrgManagerPolicyRoleLabel,
  getOrgManagerPurchaseUnavailableLabel,
  getOrgManagerSeatsInUseLabel,
  getOrgManagerSeatsLabel,
  getOrgManagerTrialDaysLabel,
  IOS_CUSTOM_ORG_BILLING_NOTICE,
  IOS_UNAVAILABLE_BILLING_NOTICE,
  ORG_MANAGER_LABELS,
} from "./labels";

test("org manager labels format variable display text", () => {
  expect(ORG_MANAGER_LABELS.directory).toBe("Roster");
  expect(ORG_MANAGER_LABELS.members).toBe("Members");
  expect(ORG_MANAGER_LABELS.policyHistory).toBe("Policy history");
  expect(ORG_MANAGER_LABELS.groupLinksTab).toBe("Links");
  expect(getOrgManagerMemberCountLabel(1)).toBe("1 member");
  expect(getOrgManagerMemberCountLabel(2)).toBe("2 members");
  expect(getOrgManagerSeatsLabel(1)).toBe("1 licensed seat");
  expect(getOrgManagerSeatsLabel(2)).toBe("2 licensed seats");
  expect(getOrgManagerSeatsInUseLabel(1, 5)).toBe("1 of 5 seats in use");
  expect(getOrgManagerEpochLabel(3)).toBe("Epoch 3");
  expect(getOrgManagerPolicyRoleLabel(null)).toBe("none");
  expect(getOrgManagerPolicyRoleLabel("member")).toBe("member");
});

test("billing status and trial labels format correctly", () => {
  expect(getOrgManagerBillingStatusLabel("local")).toBe("Local only");
  expect(getOrgManagerBillingStatusLabel("trialing")).toBe("Free trial");
  expect(getOrgManagerBillingStatusLabel("active")).toBe("Active subscription");
  expect(getOrgManagerBillingStatusLabel("disabled")).toBe("Sync disabled");
  expect(getOrgManagerTrialDaysLabel(1)).toBe("1 day left");
  expect(getOrgManagerTrialDaysLabel(5)).toBe("5 days left");
  expect(ORG_MANAGER_LABELS.billingManageSubscription).toBe(
    "Manage subscription",
  );
  const appStoreMessage =
    getOrgManagerBillingSubscriptionMoveMessage("app_store");
  expect(appStoreMessage).toContain("App Store account");
  expect(appStoreMessage).not.toContain("Google");
  expect(appStoreMessage).toContain(
    "eligible for permanent deletion after 30 days",
  );
  expect(appStoreMessage).toContain("creates a new organization");

  const playStoreMessage =
    getOrgManagerBillingSubscriptionMoveMessage("play_store");
  expect(playStoreMessage).toContain("Google Play account");
  expect(playStoreMessage).not.toContain("Apple");

  for (const store of ["test_store", null] as const) {
    const fallbackMessage = getOrgManagerBillingSubscriptionMoveMessage(store);
    expect(fallbackMessage).toContain("store account");
    expect(fallbackMessage).not.toContain("Apple");
    expect(fallbackMessage).not.toContain("Google");
  }
});

test("billing history labels cover invoice and licensed-seat events", () => {
  for (const [eventType, expected] of [
    ["INVOICE_PAID", "Invoice paid"],
    ["free_trial_initialized", "Free trial started"],
    ["free_trial_expired", "Free trial expired"],
    ["licensed_seat_count_initialized", "Licensed seats initialized"],
    ["licensed_seat_count_decreased", "Licensed seats decreased"],
    ["licensed_seat_count_increased", "Licensed seats increased"],
    ["licensed_seat_count_reset", "Licensed seats reset"],
    ["TRANSFER_IN", "Subscription moved here"],
    ["TRANSFER_OUT", "Subscription moved away"],
  ] as const) {
    expect(getOrgManagerBillingEventLabel(eventType)).toBe(expected);
  }
});

test("purchase-unavailable labels omit web and browser steering when external copy is hidden", () => {
  const labels = [
    { hideExternalPurchaseCopy: true, nativePurchaseRestricted: true },
    { hideExternalPurchaseCopy: true, nativePurchaseRestricted: false },
    { hideExternalPurchaseCopy: false, nativePurchaseRestricted: true },
    { hideExternalPurchaseCopy: false, nativePurchaseRestricted: false },
  ].map(getOrgManagerPurchaseUnavailableLabel);

  expect(labels).toEqual([
    IOS_CUSTOM_ORG_BILLING_NOTICE,
    IOS_UNAVAILABLE_BILLING_NOTICE,
    ORG_MANAGER_LABELS.billingCustomOrganizationWebOnly,
    ORG_MANAGER_LABELS.billingPurchaseUnavailable,
  ]);
  expect(labels.slice(0, 2).join(" ")).not.toMatch(/web|browser/i);
});
