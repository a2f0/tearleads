import { mock } from "bun:test";
import type {
  PurchasesCapability,
  SessionCreateOrganizationResult,
  SyncPurchaseResult,
  SyncSubscriptionOption,
} from "@tearleads/client-sdk";
import type { OrganizationNativePurchaseEligibilityResponse } from "@tearleads/validators/response";
import { renderHook } from "@testing-library/react";
import { type PropsWithChildren, useLayoutEffect } from "react";
import type { AppDiagnostics } from "../../../src/host/AppDiagnostics";
import type { CreatePurchasesFn } from "../../../src/host/AppHostConfig";
import {
  type BillingActions,
  useBillingActions,
} from "../../../src/mini-apps/org-manager/hooks/useBillingActions";
import { DirectCheckoutProvider } from "../../../src/providers/direct-checkout/DirectCheckoutProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import {
  LogProvider,
  useLogEntries,
} from "../../../src/providers/logging/LogProvider";
import { PurchasesProvider } from "../../../src/providers/purchases/PurchasesProvider";
import { createHostConfigForTest } from "../testHostConfig";

/** Suspends post-purchase polling by default so tests can drive settlement. */
const NO_POLL: readonly number[] = [60_000];

export const OPTION: SyncSubscriptionOption = {
  tierId: "solo",
  seatLimit: 1,
  packageId: "monthly",
  productId: "sync_solo_monthly",
  title: "Sync",
  description: "Cloud sync",
  priceLabel: "$4.99",
};

export const RESTORE_ORGANIZATION: SessionCreateOrganizationResult = {
  containerId: "restored-root",
  organizationId: "restored-org",
};

type BillingTraceEntry = {
  level: "error" | "info";
  message: string;
};

export function purchaseTraceEntries(
  entries: ReadonlyArray<BillingTraceEntry>,
): BillingTraceEntry[] {
  return entries.filter(({ message }) =>
    message.startsWith("billing purchase "),
  );
}

export function createPurchases(
  purchaseResult: SyncPurchaseResult,
): PurchasesCapability {
  const purchases: PurchasesCapability = {
    bindOrganization: mock(() => Promise.resolve()),
    isAvailable: true,
    nativeStore: "test_store",
    identify: mock(() => Promise.resolve()),
    reset: mock(() => Promise.resolve()),
    listSyncOptions: mock(() => Promise.resolve([OPTION])),
    moveNativeSubscription: mock(
      async (
        input: Parameters<PurchasesCapability["moveNativeSubscription"]>[0],
      ) => {
        if (!purchaseResult.syncEntitlementActive) {
          throw new Error("The restored receipt has no sync entitlement");
        }
        const organizationId = await input.prepareClaim();
        if (!organizationId) {
          throw new Error(
            "The native subscription destination was not prepared",
          );
        }
        if (!(await input.claim(organizationId, "test_store"))) {
          throw new Error("The server did not accept the native subscription");
        }
        await purchases.bindOrganization({
          organizationId,
        });
        return { organizationId };
      },
    ),
    purchaseSync: mock(() => Promise.resolve(purchaseResult)),
    hasActiveSyncEntitlement: mock(() => Promise.resolve(false)),
  };
  return purchases;
}

function wrapper(
  createPurchasesFn: CreatePurchasesFn,
  diagnostics: AppDiagnostics | undefined,
) {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost",
    createPurchases: createPurchasesFn,
    wsUrl: "ws://localhost",
  });

  return function BillingActionsWrapper({ children }: PropsWithChildren) {
    return (
      <AppHostConfigProvider value={hostConfig}>
        <PurchasesProvider>
          <DirectCheckoutProvider>
            <LogProvider diagnostics={diagnostics}>{children}</LogProvider>
          </DirectCheckoutProvider>
        </PurchasesProvider>
      </AppHostConfigProvider>
    );
  };
}

/**
 * A diagnostics fake that records every captured error, so a test can prove
 * the flow hands the ORIGINAL Error to the adapter (the only path to Sentry).
 */
export function createCapturingDiagnostics() {
  const captured: unknown[] = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => undefined,
    captureError: (error) => {
      captured.push(error);
    },
  };
  return { captured, diagnostics };
}

export function renderBillingActions(input: {
  activationPollDelaysMs?: readonly number[];
  billingIsActive?: boolean;
  billingPendingSeatCount?: number | null;
  billingSeatCount?: number | null;
  purchases: PurchasesCapability;
  nativePurchaseAllowed?: boolean;
  optionsRetryDelaysMs?: readonly number[];
  checkNativePurchaseEligibility?: () => Promise<OrganizationNativePurchaseEligibilityResponse | null>;
  activateRestoredOrganization?: (
    organization: SessionCreateOrganizationResult,
  ) => Promise<void>;
  claimNativeSubscription?: (organizationId: string) => Promise<boolean>;
  createRestoreOrganization?: () => Promise<SessionCreateOrganizationResult | null>;
  refresh?: () => Promise<void>;
  startTrial?: () => Promise<boolean>;
  observeLayout?: () => void;
  /** Receives every Error `logError` forwards; omit to discard them. */
  diagnostics?: AppDiagnostics;
}) {
  return renderHook<
    BillingActions & {
      logEntries: ReadonlyArray<{
        level: "error" | "info";
        message: string;
      }>;
    },
    {
      billingIsActive: boolean;
      billingPendingSeatCount?: number | null;
      billingSeatCount?: number | null;
      isOrgAdmin?: boolean;
      organizationId: string;
      userId: string;
    }
  >(
    ({
      billingIsActive,
      billingPendingSeatCount,
      billingSeatCount,
      isOrgAdmin,
      organizationId,
      userId,
    }) => {
      const actions = useBillingActions({
        activateRestoredOrganization:
          input.activateRestoredOrganization ?? (() => Promise.resolve()),
        activationPollDelaysMs: input.activationPollDelaysMs ?? NO_POLL,
        billingIsActive,
        billingPendingSeatCount: billingPendingSeatCount ?? null,
        billingSeatCount: billingSeatCount ?? null,
        claimNativeSubscription:
          input.claimNativeSubscription ?? (() => Promise.resolve(true)),
        checkNativePurchaseEligibility:
          input.checkNativePurchaseEligibility ??
          (() => Promise.resolve({ eligible: true, reason: null })),
        completeRestoreOrganization: () => Promise.resolve(true),
        createRestoreOrganization:
          input.createRestoreOrganization ??
          (() => Promise.resolve(RESTORE_ORGANIZATION)),
        isOrgAdmin: isOrgAdmin ?? true,
        nativePurchaseAllowed: input.nativePurchaseAllowed ?? true,
        ...(input.optionsRetryDelaysMs
          ? { optionsRetryDelaysMs: input.optionsRetryDelaysMs }
          : {}),
        organizationId,
        refresh: input.refresh ?? (() => Promise.resolve()),
        startTrial: input.startTrial ?? (() => Promise.resolve(true)),
        userId,
      });
      useLayoutEffect(() => {
        input.observeLayout?.();
      }, [organizationId, userId]);
      const entries = useLogEntries();
      return {
        ...actions,
        logEntries: entries.map(({ level, message }) => ({ level, message })),
      };
    },
    {
      initialProps: {
        billingIsActive: input.billingIsActive ?? false,
        billingPendingSeatCount: input.billingPendingSeatCount ?? null,
        billingSeatCount: input.billingSeatCount ?? null,
        organizationId: "org-1",
        userId: "user-1",
      },
      wrapper: wrapper(() => input.purchases, input.diagnostics),
    },
  );
}
