import type {
  OrganizationBillingHistoryEntry,
  OrganizationBillingView,
} from "@tearleads/client-sdk";
import type { BillingViewProps } from "../../../src/mini-apps/org-manager/billing/BillingView";

export function createBillingViewFixture(
  overrides: Partial<OrganizationBillingView> = {},
): OrganizationBillingView {
  return {
    status: "local",
    canSync: false,
    isLocal: true,
    isTrialing: false,
    isActive: false,
    trialDaysRemaining: null,
    trialEndsAtMs: null,
    currentPeriodStartsAtMs: null,
    currentPeriodEndsAtMs: null,
    seatCount: 0,
    assignedSeatCount: 0,
    currentUserHasSyncSeat: false,
    syncSeatUnavailable: false,
    pendingSeatCount: null,
    canCancelDirectly: false,
    subscriptionSource: null,
    needsAttention: false,
    ...overrides,
  };
}

export function createBillingViewProps(
  overrides: Partial<BillingViewProps> = {},
): BillingViewProps {
  return {
    view: createBillingViewFixture(),
    loading: false,
    error: null,
    isOrgAdmin: true,
    purchaseAvailable: false,
    restoreAvailable: false,
    canSubscribe: false,
    minimumSeatCount: 1,
    options: [],
    managementUrl: null,
    busy: null,
    activationPending: false,
    actionError: null,
    actionErrorIsOptionsError: false,
    optionsRetryAvailable: false,
    onManageSubscription: () => undefined,
    onStartTrial: () => undefined,
    onSubscribe: () => undefined,
    onRestore: () => undefined,
    onRetryOptions: () => undefined,
    retryingOptions: false,
    ...overrides,
  };
}

export function createBillingHistoryEntryFixture(
  overrides: Partial<OrganizationBillingHistoryEntry> = {},
): OrganizationBillingHistoryEntry {
  return {
    id: "history-entry",
    category: "lifecycle",
    provider: "revenuecat",
    environment: null,
    eventType: "INITIAL_PURCHASE",
    outcome: "applied",
    occurredAt: "2026-07-01T12:00:00.000Z",
    productId: null,
    transactionId: null,
    invoiceId: null,
    subscriptionId: null,
    billingReason: null,
    seatCount: null,
    seatDelta: null,
    activeSeatCount: null,
    priceId: null,
    unitAmount: null,
    currency: null,
    interval: null,
    intervalCount: null,
    totalAmount: null,
    totalCurrency: null,
    periodStartsAt: null,
    periodEndsAt: null,
    ...overrides,
  };
}

export const NON_ADMIN_BILLING_SCOPE = {
  billingIsActive: false,
  isOrgAdmin: false,
  organizationId: "org-1",
  userId: "user-1",
} as const;
