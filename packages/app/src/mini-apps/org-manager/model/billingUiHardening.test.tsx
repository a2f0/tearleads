import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type PurchasesCapability,
  PurgedOrganizationRecoveryBillingRequiredError,
  type SessionRecoverOrganizationResult,
  type SyncSubscriptionOption,
} from "@tearleads/client-sdk";
import type { StripePlanChange } from "@tearleads/validators/response";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  restoreBillingPanelSpies,
  spies,
  stubEnvironment,
  wrapper,
} from "../../../../test/helpers/billingPanelTestKit";
import { createMockEngineClient } from "../../../../test/helpers/mockEngineClient";
import { billingFixture } from "../../../../test/helpers/organizationBillingTestFixtures";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import * as EngineOrgBilling from "../../../providers/engine/engineOrgBilling";
import * as EnginePurgedOrgRecovery from "../../../providers/engine/enginePurgedOrgRecovery";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import * as IdentityProvider from "../../../providers/identity/IdentityProvider";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { PurchasesProvider } from "../../../providers/purchases/PurchasesProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { BillingPanel } from "../billing/BillingPanel";
import { PLAN_CHANGE_LABELS } from "../billing/checkoutCopy";
import { useBillingActions } from "../hooks/useBillingActions";
import { usePurgedOrganizationRecovery } from "../hooks/usePurgedOrganizationRecovery";
import { ORG_MANAGER_LABELS } from "../labels";
import { useStripePlanChange } from "./useStripePlanChange";

const SOLO_OPTION = {
  currency: "usd",
  interval: "month",
  intervalCount: 1,
  priceId: "price_solo",
  productName: "Solo Sync",
  seatLimit: 1,
  tierId: "solo" as const,
  unitAmount: 499,
};
const TEAM_OPTION = {
  currency: "usd",
  interval: "month",
  intervalCount: 1,
  priceId: "price_team",
  productName: "Team Sync",
  seatLimit: 5,
  tierId: "team_5" as const,
  unitAmount: 999,
};

const TEAM_10_OPTION = {
  currency: "usd",
  interval: "month",
  intervalCount: 1,
  priceId: "price_team_10",
  productName: "Team Sync (10)",
  seatLimit: 10,
  tierId: "team_10" as const,
  unitAmount: 1999,
};

afterEach(() => {
  cleanup();
  restoreBillingPanelSpies();
});

test("downgrade notice omits trailing date placeholder when renewal date is empty", () => {
  expect(PLAN_CHANGE_LABELS.downgradeNotice("Solo Sync", "")).toBe(
    "Switch to Solo Sync at renewal? You keep your current plan until then, with no credit for the rest of this period.",
  );
  expect(PLAN_CHANGE_LABELS.downgradeNotice("Solo Sync", "May 1, 2027")).toBe(
    "Switch to Solo Sync at renewal on May 1, 2027? You keep your current plan until then, with no credit for the rest of this period.",
  );
});

test("dismisses an open plan-change confirmation when the roster outgrows the chosen tier", async () => {
  spies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations: {
        changeStripePlan: () => Promise.resolve("scheduled"),
        loadStripeCheckoutOptions: () =>
          Promise.resolve({ options: [SOLO_OPTION, TEAM_OPTION] }),
      },
    } as never),
  );
  const { result, rerender } = renderHook(
    ({ rosterSeatCount }: { rosterSeatCount: number }) =>
      useStripePlanChange({
        organizationId: "org-1",
        refresh: () => Promise.resolve(),
        rosterSeatCount,
        seatCount: 5,
      }),
    { initialProps: { rosterSeatCount: 1 }, wrapper: LogProvider },
  );
  await waitFor(() => expect(result.current.offer.status).toBe("ready"));

  act(() => result.current.choose(SOLO_OPTION));
  expect(result.current.state.kind).toBe("confirming");

  rerender({ rosterSeatCount: 3 });
  await waitFor(() => expect(result.current.state.kind).toBe("idle"));
});

test("cross-locks inline cancellation and Stripe plan switching while either is in flight", async () => {
  let resolvePlanChange: ((value: StripePlanChange) => void) | undefined;
  let resolveCancel: ((value: { cancelAt: number | null }) => void) | undefined;
  stubEnvironment(true, {
    canCancelDirectly: true,
    isActive: true,
    loadStripeCheckoutOptions: () =>
      Promise.resolve({ options: [SOLO_OPTION, TEAM_OPTION, TEAM_10_OPTION] }),
    subscriptionSource: "stripe",
  });
  spies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: true },
      organizations: {
        cancelStripeSubscription: () =>
          new Promise<{ cancelAt: number | null }>((resolve) => {
            resolveCancel = resolve;
          }),
        changeStripePlan: () =>
          new Promise<StripePlanChange>((resolve) => {
            resolvePlanChange = resolve;
          }),
        claimNativeSubscription: () => Promise.resolve(null),
        loadBillingHistory: () => Promise.resolve(null),
        loadBillingManagementUrl: () =>
          Promise.resolve({ managementUrl: null }),
        loadStripeCheckoutOptions: () =>
          Promise.resolve({
            options: [SOLO_OPTION, TEAM_OPTION, TEAM_10_OPTION],
          }),
      },
    } as never),
  );

  const view = render(
    <BillingPanel isOrgAdmin organizationId="org-1" userId="user-1" />,
    { wrapper },
  );

  const upgradeButton = await view.findByRole("button", {
    name: ORG_MANAGER_LABELS.billingUpgradePlan,
  });
  fireEvent.click(upgradeButton);
  fireEvent.click(
    await view.findByRole("button", {
      name: PLAN_CHANGE_LABELS.confirmUpgrade,
    }),
  );

  await waitFor(() =>
    expect(
      (
        view.getByRole("button", {
          name: ORG_MANAGER_LABELS.billingCancelSubscription,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true),
  );
  await act(async () => resolvePlanChange?.("upgraded"));
  await waitFor(() =>
    expect(
      (
        view.getByRole("button", {
          name: ORG_MANAGER_LABELS.billingCancelSubscription,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false),
  );

  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.billingCancelSubscription,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.billingCancelSubscriptionConfirm,
    }),
  );
  await waitFor(() =>
    expect(
      (
        view.getByRole("button", {
          name: ORG_MANAGER_LABELS.billingUpgradePlan,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true),
  );
  await act(async () => resolveCancel?.({ cancelAt: 1893456000 }));
});

test("startTrial and subscribe drop synchronous double submissions before re-render", async () => {
  let resolveTrial: ((ok: boolean) => void) | undefined;
  let resolvePurchase:
    | ((result: { syncEntitlementActive: boolean }) => void)
    | undefined;
  const startTrial = mock(
    () =>
      new Promise<boolean>((resolve) => {
        resolveTrial = resolve;
      }),
  );
  const purchaseSync = mock(
    () =>
      new Promise<{ syncEntitlementActive: boolean }>((resolve) => {
        resolvePurchase = resolve;
      }),
  );
  const option: SyncSubscriptionOption = {
    description: "Cloud sync",
    packageId: "monthly",
    priceLabel: "$4.99",
    productId: "sync_solo_monthly",
    seatLimit: 1,
    tierId: "solo",
    title: "Sync",
  };
  const purchases: PurchasesCapability = {
    bindOrganization: () => Promise.resolve(),
    hasActiveSyncEntitlement: () => Promise.resolve(false),
    identify: () => Promise.resolve(),
    isAvailable: true,
    listSyncOptions: () => Promise.resolve([option]),
    moveNativeSubscription: () => Promise.reject(new Error("unused")),
    nativeStore: null,
    purchaseSync,
    reset: () => Promise.resolve(),
  } as never;
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost",
    createPurchases: () => purchases,
    wsUrl: "ws://localhost",
  });
  function ActionsWrapper({ children }: PropsWithChildren) {
    return (
      <AppHostConfigProvider value={hostConfig}>
        <PurchasesProvider>
          <LogProvider>{children}</LogProvider>
        </PurchasesProvider>
      </AppHostConfigProvider>
    );
  }
  const { result } = renderHook(
    () =>
      useBillingActions({
        activateRestoredOrganization: () => Promise.resolve(),
        billingIsActive: false,
        billingPendingSeatCount: null,
        billingSeatCount: null,
        checkNativePurchaseEligibility: () =>
          Promise.resolve({ eligible: true, reason: null }),
        claimNativeSubscription: () => Promise.resolve(true),
        completeRestoreOrganization: () => Promise.resolve(true),
        createRestoreOrganization: () => Promise.resolve(null),
        isOrgAdmin: true,
        organizationId: "org-1",
        refresh: () => Promise.resolve(),
        startTrial,
        userId: "user-1",
      }),
    { wrapper: ActionsWrapper },
  );
  await waitFor(() => expect(result.current.canSubscribe).toBe(true));

  act(() => {
    result.current.startTrial();
    result.current.startTrial();
  });
  expect(startTrial).toHaveBeenCalledTimes(1);
  await act(async () => resolveTrial?.(true));

  act(() => {
    result.current.subscribe(option);
    result.current.subscribe(option);
  });
  await waitFor(() => expect(purchaseSync).toHaveBeenCalledTimes(1));
  await act(async () => resolvePurchase?.({ syncEntitlementActive: true }));
});

test("unpaid purge-recovery refresh keeps awaiting-billing copy and stable references", async () => {
  const billingRequired = () =>
    new PurgedOrganizationRecoveryBillingRequiredError(
      "replacement-org",
      "local",
      "replacement-root",
    );
  let rejectSecond: ((error: Error) => void) | undefined;
  let attempts = 0;
  const recoverPurgedOrganization = mock(() => {
    attempts += 1;
    return attempts === 1
      ? Promise.reject(billingRequired())
      : new Promise<SessionRecoverOrganizationResult | null>(
          (_resolve, reject) => {
            rejectSecond = reject;
          },
        );
  });
  const localFixture = billingFixture(false, false, false);
  const purgedFixture = billingFixture(false, false, false);
  const mockEngine = createMockEngineClient();
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockImplementation(
      async (_client, organizationId) => ({
        ...localFixture.billing,
        organizationId,
        status: "local",
      }),
    ),
    spyOn(
      EnginePurgedOrgRecovery,
      "recoverEnginePurgedOrganization",
    ).mockImplementation(recoverPurgedOrganization),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession: () => Promise.resolve(true),
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: true },
      organizations: {
        loadBillingForOrganization: (organizationId: string) =>
          Promise.resolve({
            ...localFixture.billing,
            organizationId,
            status: "local",
          }),
        startTrial: () => Promise.resolve(null),
      },
      session: {},
    } as never),
  );
  const sourceBilling = {
    billing: {
      ...purgedFixture.billing,
      organizationId: "purged-org",
      status: "purged" as const,
    },
    error: null,
    loading: false,
    refresh: () => Promise.resolve(),
    startTrial: () => Promise.resolve(false),
    view: {
      ...purgedFixture.view,
      isLocal: false,
      needsAttention: true,
      status: "purged" as const,
    },
  };
  const { result } = renderHook(
    () =>
      usePurgedOrganizationRecovery({
        enabled: true,
        organizationId: "purged-org",
        sourceBilling,
        userId: "user-1",
      }),
    { wrapper: LogProvider },
  );
  await waitFor(() => expect(result.current.replacement).not.toBeNull());
  const firstReplacement = result.current.replacement;
  const firstRefresh = result.current.refresh;

  let pendingRefresh: Promise<void> = Promise.resolve();
  act(() => {
    pendingRefresh = result.current.refresh();
  });
  await waitFor(() => expect(rejectSecond).toBeDefined());
  expect(result.current.message).toBe(
    ORG_MANAGER_LABELS.purgeRecoveryBillingRequired,
  );
  await act(async () => {
    rejectSecond?.(billingRequired());
    await pendingRefresh;
  });
  expect(result.current.replacement).toBe(firstReplacement);
  expect(result.current.refresh).toBe(firstRefresh);
});
