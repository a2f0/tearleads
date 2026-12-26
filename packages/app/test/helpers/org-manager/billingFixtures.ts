import { expect, mock, spyOn } from "bun:test";
import type {
  OrganizationBillingHistoryEntry,
  OrganizationBillingView,
  PurchasesCapability,
  SyncPurchaseResult,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import type { BillingViewProps } from "../../../src/mini-apps/org-manager/billing/BillingView";
import type { BillingActions } from "../../../src/mini-apps/org-manager/hooks/useBillingActions";
import * as LogProvider from "../../../src/providers/logging/LogProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import {
  createPurchases,
  OPTION,
  renderBillingActions,
} from "../billingActionsTestKit";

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

export interface BillingSpyScope {
  readonly add: (spy: { mockRestore: () => void }) => void;
  readonly restore: () => void;
  readonly stubLog: () => [string | Error, unknown][];
  readonly stubOrganizations: (
    organizations: Record<string, unknown>,
    online?: boolean,
  ) => [string | Error, unknown][];
}

export function createBillingSpyScope(): BillingSpyScope {
  const spies: { mockRestore: () => void }[] = [];

  const stubLog = (): [string | Error, unknown][] => {
    const logged: [string | Error, unknown][] = [];
    spies.push(
      spyOn(LogProvider, "useLog").mockReturnValue({
        log: () => undefined,
        logError: (message, cause) => {
          logged.push([message, cause]);
        },
      }),
    );
    return logged;
  };

  return {
    add(spy) {
      spies.push(spy);
    },
    restore() {
      cleanup();
      while (spies.length > 0) {
        spies.pop()?.mockRestore();
      }
    },
    stubLog,
    stubOrganizations(organizations, online = true) {
      spies.push(
        spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
          network: { online },
          organizations,
        } as never),
      );
      return stubLog();
    },
  };
}

export interface PresentedPurchaseFlow {
  readonly purchaseSync: ReturnType<typeof mock>;
  readonly resolvers: Array<(value: SyncPurchaseResult) => void>;
  readonly result: {
    readonly current: BillingActions & {
      readonly logEntries: ReadonlyArray<{
        readonly level: "error" | "info";
        readonly message: string;
      }>;
    };
  };
}

export async function startPresentedPurchaseAndSwitchUser(): Promise<PresentedPurchaseFlow> {
  const resolvers: Array<(value: SyncPurchaseResult) => void> = [];
  const purchaseSync = mock((input: { onProviderPresented?: () => void }) => {
    input.onProviderPresented?.();
    return new Promise<SyncPurchaseResult>((resolve) => {
      resolvers.push(resolve);
    });
  });
  const purchases: PurchasesCapability = {
    ...createPurchases({ syncEntitlementActive: true }),
    purchaseSync,
  };
  const rendered = renderBillingActions({ purchases });
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([OPTION]),
  );
  act(() => rendered.result.current.subscribe(OPTION));
  await waitFor(() => expect(purchaseSync).toHaveBeenCalledTimes(1));
  rendered.rerender({
    billingIsActive: false,
    organizationId: "org-1",
    userId: "user-2",
  });
  return { purchaseSync, resolvers, result: rendered.result };
}

export const NON_ADMIN_BILLING_SCOPE = {
  billingIsActive: false,
  isOrgAdmin: false,
  organizationId: "org-1",
  userId: "user-1",
} as const;
