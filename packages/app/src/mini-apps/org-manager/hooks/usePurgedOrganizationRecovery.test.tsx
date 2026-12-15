import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  PurgedOrganizationRecoveryBillingRequiredError,
  type SessionRecoverOrganizationResult,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { type PropsWithChildren, useState } from "react";
import { createMockEngineClient } from "../../../../test/helpers/mockEngineClient";
import { billingFixture } from "../../../../test/helpers/organizationBillingTestFixtures";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import type { AppDiagnostics } from "../../../host/AppDiagnostics";
import * as BillingProvider from "../../../providers/billing/BillingProvider";
import { DirectCheckoutProvider } from "../../../providers/direct-checkout/DirectCheckoutProvider";
import * as EngineOrgBilling from "../../../providers/engine/engineOrgBilling";
import * as EnginePurgedOrgRecovery from "../../../providers/engine/enginePurgedOrgRecovery";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import * as IdentityProvider from "../../../providers/identity/IdentityProvider";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { PurchasesProvider } from "../../../providers/purchases/PurchasesProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { BillingPanel } from "../billing/BillingPanel";
import { ORG_MANAGER_LABELS } from "../labels";

const SOURCE_ORGANIZATION_ID = "purged-org";
const REPLACEMENT_CONTAINER_ID = "replacement-root";
const REPLACEMENT_ORGANIZATION_ID = "replacement-org";
const spies: { mockRestore: () => void }[] = [];

afterEach(() => {
  cleanup();
  while (spies.length > 0) spies.pop()?.mockRestore();
});

function billing(status: "active" | "local", organizationId: string) {
  const fixture = billingFixture(
    status === "active",
    status === "active",
    false,
  );
  return { ...fixture.billing, organizationId, status };
}

function billingState(status: "active" | "purged", organizationId: string) {
  const active = status === "active";
  const fixture = billingFixture(active, active, false);
  return {
    billing: { ...fixture.billing, organizationId, status },
    error: null,
    loading: false,
    refresh: () => Promise.resolve(),
    startTrial: () => Promise.resolve(false),
    view: {
      ...fixture.view,
      isLocal: false,
      needsAttention: !active,
      status,
    },
  };
}

function stubSourceBilling() {
  spies.push(
    spyOn(BillingProvider, "useOrganizationBilling").mockReturnValue(
      billingState("purged", SOURCE_ORGANIZATION_ID),
    ),
  );
}

function stubReplacementEngineBilling(
  loadBillingForOrganization: (
    organizationId: string,
  ) => Promise<ReturnType<typeof billing> | null>,
) {
  const mockEngine = createMockEngineClient();
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockImplementation(
      (_client, organizationId) => loadBillingForOrganization(organizationId),
    ),
    spyOn(EngineOrgBilling, "loadEngineBillingHistory").mockResolvedValue(null),
    spyOn(EngineOrgBilling, "loadEngineBillingManagementUrl").mockResolvedValue(
      null,
    ),
    spyOn(
      EngineOrgBilling,
      "loadEngineStripeCheckoutOptions",
    ).mockResolvedValue({ options: [] }),
  );
}

function wrapperWithPurchases(
  purchaseSync: (input: {
    organizationId: string;
  }) => Promise<{ syncEntitlementActive: boolean }>,
  diagnostics?: AppDiagnostics,
) {
  return function Wrapper({ children }: PropsWithChildren) {
    const hostConfig = createHostConfigForTest({
      apiBaseUrl: "http://localhost",
      createDirectCheckout: () => ({ isAvailable: false }) as never,
      createPurchases: () =>
        ({
          bindOrganization: () => Promise.resolve(),
          hasActiveSyncEntitlement: () => Promise.resolve(false),
          identify: () => Promise.resolve(),
          isAvailable: true,
          listSyncOptions: () =>
            Promise.resolve([
              {
                description: "Cloud sync",
                packageId: "monthly",
                priceLabel: "$4.99",
                productId: "sync_solo_monthly",
                seatLimit: 1,
                tierId: "solo",
                title: "Sync",
              },
            ]),
          moveNativeSubscription: () => Promise.reject(new Error("unused")),
          nativeStore: null,
          purchaseSync,
          reset: () => Promise.resolve(),
        }) as never,
      wsUrl: "ws://localhost",
    });
    return (
      <AppHostConfigProvider value={hostConfig}>
        <PurchasesProvider>
          <LogProvider diagnostics={diagnostics}>
            <DirectCheckoutProvider>{children}</DirectCheckoutProvider>
          </LogProvider>
        </PurchasesProvider>
      </AppHostConfigProvider>
    );
  };
}

test("bills the durable replacement and resumes purge recovery after payment", async () => {
  stubSourceBilling();
  let replacementStatus: "active" | "local" = "local";
  const recovered: SessionRecoverOrganizationResult = {
    containerId: REPLACEMENT_CONTAINER_ID,
    organizationId: REPLACEMENT_ORGANIZATION_ID,
    replacedOrganizationId: SOURCE_ORGANIZATION_ID,
    reset: { clearedOrganizationId: SOURCE_ORGANIZATION_ID } as never,
  };
  const recoverPurgedOrganization = mock(
    async (
      _input: EnginePurgedOrgRecovery.RecoverEnginePurgedOrganizationInput,
    ) => {
      if (replacementStatus === "local") {
        throw new PurgedOrganizationRecoveryBillingRequiredError(
          REPLACEMENT_ORGANIZATION_ID,
          "local",
          REPLACEMENT_CONTAINER_ID,
        );
      }
      return recovered;
    },
  );
  const loadBillingForOrganization = mock((organizationId: string) =>
    Promise.resolve(billing(replacementStatus, organizationId)),
  );
  stubReplacementEngineBilling(loadBillingForOrganization);
  const persistSession = mock(() => Promise.resolve(true));
  const purchaseSync = mock(async (_input: { organizationId: string }) => {
    replacementStatus = "active";
    return { syncEntitlementActive: true };
  });
  spies.push(
    spyOn(
      EnginePurgedOrgRecovery,
      "recoverEnginePurgedOrganization",
    ).mockImplementation(recoverPurgedOrganization),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations: {
        checkNativePurchaseEligibility: () => Promise.resolve(null),
        claimNativeSubscription: () => Promise.resolve(null),
        loadBillingForOrganization,
        loadBillingManagementUrl: () => Promise.resolve(null),
        loadStripeCheckoutOptions: () => Promise.resolve({ options: [] }),
        startTrial: () => Promise.resolve(null),
      },
      session: {},
    } as never),
  );

  const view = render(
    <BillingPanel
      isOrgAdmin
      isPersonalOrganization
      organizationId={SOURCE_ORGANIZATION_ID}
      userId="user-1"
    />,
    { wrapper: wrapperWithPurchases(purchaseSync) },
  );

  await view.findByText(ORG_MANAGER_LABELS.purgeRecoveryBillingRequired);
  fireEvent.click(
    await view.findByRole("button", {
      name: ORG_MANAGER_LABELS.billingSubscribe,
    }),
  );

  await waitFor(() =>
    expect(recoverPurgedOrganization).toHaveBeenCalledTimes(2),
  );
  expect(recoverPurgedOrganization.mock.calls[0]?.[0].organizationId).toBe(
    SOURCE_ORGANIZATION_ID,
  );
  expect(recoverPurgedOrganization.mock.calls[1]?.[0].organizationId).toBe(
    SOURCE_ORGANIZATION_ID,
  );
  expect(purchaseSync.mock.calls[0]?.[0].organizationId).toBe(
    REPLACEMENT_ORGANIZATION_ID,
  );
  expect(
    loadBillingForOrganization.mock.calls.every(
      ([organizationId]) => organizationId === REPLACEMENT_ORGANIZATION_ID,
    ),
  ).toBe(true);
  expect(persistSession).toHaveBeenCalledTimes(1);
});

test("surfaces and retries a finalized recovery whose session was not persisted", async () => {
  const recovered: SessionRecoverOrganizationResult = {
    containerId: REPLACEMENT_CONTAINER_ID,
    organizationId: REPLACEMENT_ORGANIZATION_ID,
    replacedOrganizationId: SOURCE_ORGANIZATION_ID,
    reset: { clearedOrganizationId: SOURCE_ORGANIZATION_ID } as never,
  };
  let liveOrganizationId = SOURCE_ORGANIZATION_ID;
  let emitOrganizationId: (organizationId: string) => void = () => undefined;
  let settleFirstPersistence: (persisted: boolean) => void = () => undefined;
  const sourceBillingState = billingState("purged", SOURCE_ORGANIZATION_ID);
  const replacementBillingState = billingState(
    "active",
    REPLACEMENT_ORGANIZATION_ID,
  );
  const recoverPurgedOrganization = mock(async () => {
    emitOrganizationId(REPLACEMENT_ORGANIZATION_ID);
    return recovered;
  });
  let persistenceAttempt = 0;
  const persistSession = mock(() => {
    persistenceAttempt += 1;
    return persistenceAttempt === 1
      ? new Promise<boolean>((resolve) => {
          settleFirstPersistence = resolve;
        })
      : Promise.resolve(true);
  });
  stubReplacementEngineBilling(() =>
    Promise.resolve(replacementBillingState.billing as never),
  );
  spies.push(
    spyOn(
      EnginePurgedOrgRecovery,
      "recoverEnginePurgedOrganization",
    ).mockImplementation(recoverPurgedOrganization),
    spyOn(BillingProvider, "useOrganizationBilling").mockImplementation(() =>
      liveOrganizationId === SOURCE_ORGANIZATION_ID
        ? sourceBillingState
        : replacementBillingState,
    ),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: true },
      organizations: {
        checkNativePurchaseEligibility: () => Promise.resolve(null),
        claimNativeSubscription: () => Promise.resolve(null),
        loadBillingForOrganization: () =>
          Promise.resolve(replacementBillingState.billing),
        loadBillingHistory: () => Promise.resolve(null),
        loadBillingManagementUrl: () => Promise.resolve(null),
        loadStripeCheckoutOptions: () => Promise.resolve({ options: [] }),
        startTrial: () => Promise.resolve(null),
      },
      session: {},
    } as never),
  );
  const captured: unknown[] = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => undefined,
    captureError: (error) => {
      captured.push(error);
    },
  };

  function SessionEmittingPanel() {
    const [organizationId, setOrganizationId] = useState(
      SOURCE_ORGANIZATION_ID,
    );
    emitOrganizationId = (nextOrganizationId) => {
      liveOrganizationId = nextOrganizationId;
      setOrganizationId(nextOrganizationId);
    };
    return (
      <BillingPanel
        isOrgAdmin
        isPersonalOrganization
        organizationId={organizationId}
        userId="user-1"
      />
    );
  }

  const view = render(<SessionEmittingPanel />, {
    wrapper: wrapperWithPurchases(
      () => new Promise(() => undefined),
      diagnostics,
    ),
  });

  await waitFor(() => expect(persistSession).toHaveBeenCalledTimes(1));
  await act(async () => settleFirstPersistence(false));
  await view.findByText(ORG_MANAGER_LABELS.purgeRecoveryFailed);
  expect(recoverPurgedOrganization).toHaveBeenCalledTimes(1);
  // The unexpected failure reaches diagnostics as the ORIGINAL Error (the
  // billing-required handoff above is an expected condition and never does).
  expect(captured).toHaveLength(1);
  expect(captured[0]).toBeInstanceOf(Error);
  expect((captured[0] as Error).message).toBe(
    "Recovered organization session was not persisted",
  );

  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.purgeRecoveryRetry }),
  );
  await waitFor(() => expect(persistSession).toHaveBeenCalledTimes(2));
  expect(recoverPurgedOrganization).toHaveBeenCalledTimes(1);
  expect(view.queryByText(ORG_MANAGER_LABELS.purgeRecoveryFailed)).toBeNull();
});

test("reopens the same durable replacement after the panel remounts", async () => {
  stubSourceBilling();
  const recoverPurgedOrganization = mock(
    (_input: EnginePurgedOrgRecovery.RecoverEnginePurgedOrganizationInput) =>
      Promise.reject(
        new PurgedOrganizationRecoveryBillingRequiredError(
          REPLACEMENT_ORGANIZATION_ID,
          "local",
          REPLACEMENT_CONTAINER_ID,
        ),
      ),
  );
  const loadBillingForOrganization = mock((organizationId: string) =>
    Promise.resolve(billing("local", organizationId)),
  );
  stubReplacementEngineBilling(loadBillingForOrganization);
  spies.push(
    spyOn(
      EnginePurgedOrgRecovery,
      "recoverEnginePurgedOrganization",
    ).mockImplementation(recoverPurgedOrganization),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession: () => Promise.resolve(true),
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations: {
        checkNativePurchaseEligibility: () => Promise.resolve(null),
        claimNativeSubscription: () => Promise.resolve(null),
        loadBillingForOrganization,
        loadBillingManagementUrl: () => Promise.resolve(null),
        loadStripeCheckoutOptions: () => Promise.resolve({ options: [] }),
        startTrial: () => Promise.resolve(null),
      },
      session: {},
    } as never),
  );
  const wrapper = wrapperWithPurchases(() => new Promise(() => undefined));
  const first = render(
    <BillingPanel
      isOrgAdmin
      isPersonalOrganization
      organizationId={SOURCE_ORGANIZATION_ID}
      userId="user-1"
    />,
    { wrapper },
  );
  await first.findByText(ORG_MANAGER_LABELS.purgeRecoveryBillingRequired);
  first.unmount();

  const second = render(
    <BillingPanel
      isOrgAdmin
      isPersonalOrganization
      organizationId={SOURCE_ORGANIZATION_ID}
      userId="user-1"
    />,
    { wrapper },
  );
  await second.findByText(ORG_MANAGER_LABELS.purgeRecoveryBillingRequired);

  expect(recoverPurgedOrganization).toHaveBeenCalledTimes(2);
  expect(
    recoverPurgedOrganization.mock.calls.every(
      ([arg]) => arg.organizationId === SOURCE_ORGANIZATION_ID,
    ),
  ).toBe(true);
});

test("an identity change cannot publish the previous identity's replacement", async () => {
  stubSourceBilling();
  const rejectAttempts: Array<(error: Error) => void> = [];
  const recoverPurgedOrganization = mock(
    (_input: EnginePurgedOrgRecovery.RecoverEnginePurgedOrganizationInput) =>
      new Promise<SessionRecoverOrganizationResult | null>((_resolve, reject) =>
        rejectAttempts.push(reject),
      ),
  );
  const loadBillingForOrganization = mock((organizationId: string) =>
    Promise.resolve(billing("local", organizationId)),
  );
  stubReplacementEngineBilling(loadBillingForOrganization);
  spies.push(
    spyOn(
      EnginePurgedOrgRecovery,
      "recoverEnginePurgedOrganization",
    ).mockImplementation(recoverPurgedOrganization),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession: () => Promise.resolve(true),
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations: {
        checkNativePurchaseEligibility: () => Promise.resolve(null),
        claimNativeSubscription: () => Promise.resolve(null),
        loadBillingForOrganization,
        loadBillingManagementUrl: () => Promise.resolve(null),
        loadStripeCheckoutOptions: () => Promise.resolve({ options: [] }),
        startTrial: () => Promise.resolve(null),
      },
      session: {},
    } as never),
  );
  const wrapper = wrapperWithPurchases(() => new Promise(() => undefined));
  const view = render(
    <BillingPanel
      isOrgAdmin
      isPersonalOrganization
      organizationId={SOURCE_ORGANIZATION_ID}
      userId="user-1"
    />,
    { wrapper },
  );
  await waitFor(() =>
    expect(recoverPurgedOrganization).toHaveBeenCalledTimes(1),
  );

  view.rerender(
    <BillingPanel
      isOrgAdmin
      isPersonalOrganization
      organizationId={SOURCE_ORGANIZATION_ID}
      userId="user-2"
    />,
  );
  await waitFor(() =>
    expect(recoverPurgedOrganization).toHaveBeenCalledTimes(2),
  );
  await act(async () => {
    rejectAttempts[0]?.(
      new PurgedOrganizationRecoveryBillingRequiredError(
        "stale-replacement",
        "local",
        "stale-root",
      ),
    );
    rejectAttempts[1]?.(
      new PurgedOrganizationRecoveryBillingRequiredError(
        REPLACEMENT_ORGANIZATION_ID,
        "local",
        REPLACEMENT_CONTAINER_ID,
      ),
    );
  });

  await view.findByText(ORG_MANAGER_LABELS.purgeRecoveryBillingRequired);
  expect(loadBillingForOrganization.mock.calls).toEqual([
    [REPLACEMENT_ORGANIZATION_ID],
  ]);
});
