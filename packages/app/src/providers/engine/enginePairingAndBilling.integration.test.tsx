import { afterEach, expect, test } from "bun:test";
import type {
  DocumentCalendarCategory,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { PairThisDevicePanel } from "../../components/identity/device-pairing/PairThisDevicePanel";
import { useCalendarSearch } from "../../mini-apps/calendar/search/useCalendarSearch";
import { useBillingHistory } from "../../mini-apps/org-manager/billing/useBillingHistory";
import { useCancelSubscription } from "../../mini-apps/org-manager/billing/useCancelSubscription";
import { DatabaseProvider } from "../db/DatabaseProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { IdentityProvider } from "../identity/IdentityProvider";
import { LocalKeyringLockProvider } from "../local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../logging/LogProvider";
import {
  TearleadsProvider,
  TearleadsRuntimeInfraOverlay,
  useTearleads,
} from "../sdk/TearleadsProvider";
import { SyncModeProvider } from "../sync-mode/SyncModeProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
import { readRecordField } from "./engineRemoteWorkflow";

const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_COLOR_MAP: ReadonlyMap<string, string | null> = new Map();
const EVENT_CATEGORIES: ReadonlyArray<DocumentCalendarCategory> = ["event"];

afterEach(cleanup);

function makeWrapper(input: {
  readonly createEngineClient: (target: {
    readonly dbName: string;
  }) => Promise<EngineClient>;
}) {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createEngineClient: async (opts) =>
      input.createEngineClient({ dbName: opts.dbName }),
    wsUrl: "wss://api.example.test/events",
  });
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <LogProvider>
        <AppHostConfigProvider value={hostConfig}>
          <LocalKeyringLockProvider>
            <SyncModeProvider>
              <TearleadsProvider>
                <EngineProvider>
                  <DatabaseProvider disabled>
                    <IdentityProvider>
                      <TearleadsRuntimeInfraOverlay
                        dbId="test-db"
                        dbStatus="ready"
                      >
                        {children}
                      </TearleadsRuntimeInfraOverlay>
                    </IdentityProvider>
                  </DatabaseProvider>
                </EngineProvider>
              </TearleadsProvider>
            </SyncModeProvider>
          </LocalKeyringLockProvider>
        </AppHostConfigProvider>
      </LogProvider>
    );
  };
}

function makePairingHarness(
  cancelled: string[],
  pairingId: string,
  sasCode: string,
) {
  return createWorkflowTransportHarness({
    onWorkflow: (_kind, operation, input) => {
      if (operation === "startDevicePairing") {
        return {
          data: {
            expiresAt: "2099-01-01T00:00:00Z",
            pairingId,
            pairingToken: `TOKEN-${pairingId}`,
            sasCode,
          },
          ok: true,
        };
      }
      if (operation === "cancelDevicePairing") {
        cancelled.push(String(readRecordField(input, "pairingId") ?? ""));
        return { data: { cancelled: true }, ok: true };
      }
      return { data: { status: "pending" }, ok: true };
    },
  });
}

test("PairThisDevicePanel does not cancel pairing on engine lifecycle change and cancels via the originating backend", async () => {
  const legacyCancelled: string[] = [];
  const cancelledA: string[] = [];
  const cancelledA2: string[] = [];
  const harnessA = makePairingHarness(cancelledA, "pair-origin-a", "123-456");
  const harnessA2 = makePairingHarness(
    cancelledA2,
    "pair-origin-a2",
    "321-654",
  );

  const captured: {
    host: EngineHostContextValue | null;
    sdk: Tearleads | null;
  } = { host: null, sdk: null };
  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.sdk = useTearleads();
    return null;
  }

  const Wrapper = makeWrapper({
    createEngineClient: async () => harnessA.client,
  });

  try {
    // Part 1: started before engine opens (legacy backend). Opening the engine
    // must NOT trigger unmount-cancel, and unmount cancels via legacy backend.
    const legacyView = render(
      <Wrapper>
        <Probe />
      </Wrapper>,
    );
    if (!captured.sdk) throw new Error("expected Tearleads");
    const sdk1 = captured.sdk;
    sdk1.devices.startPairing = async () => ({
      pairing: {
        expiresAt: "2099-01-01T00:00:00Z",
        pairingId: "pair-origin-legacy",
        sasCode: "987-654",
        token: "TOKEN-ORIGIN-LEGACY",
      },
      status: "started",
    });
    sdk1.devices.pollPairing = async () => ({
      expiresAt: "2099-01-01T00:00:00Z",
      status: "pending",
    });
    sdk1.devices.cancelPairing = async (pairingId: string) => {
      legacyCancelled.push(pairingId);
    };

    legacyView.rerender(
      <Wrapper>
        <Probe />
        <PairThisDevicePanel
          onBack={() => undefined}
          onPaired={() => undefined}
          registerBackAction={false}
        />
      </Wrapper>,
    );
    await waitFor(() => {
      expect(legacyView.container.textContent).toContain("987-654");
    });
    await act(async () => {
      await captured.host?.open({
        dbName: "db-a",
        key: "",
        persistence: "memory",
        scopeKey: "db-a",
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(legacyCancelled).toEqual([]);
    expect(cancelledA).toEqual([]);
    legacyView.unmount();
    await waitFor(() => {
      expect(legacyCancelled).toEqual(["pair-origin-legacy"]);
    });
    expect(cancelledA).toEqual([]);

    // Part 2: started on engine A2, then unmounted -> cancels on engine A2.
    const Wrapper2 = makeWrapper({
      createEngineClient: async () => harnessA2.client,
    });
    const engineView = render(
      <Wrapper2>
        <Probe />
      </Wrapper2>,
    );
    await act(async () => {
      await captured.host?.open({
        dbName: "db-a2",
        key: "",
        persistence: "memory",
        scopeKey: "db-a2",
      });
    });
    engineView.rerender(
      <Wrapper2>
        <Probe />
        <PairThisDevicePanel
          onBack={() => undefined}
          onPaired={() => undefined}
          registerBackAction={false}
        />
      </Wrapper2>,
    );
    await waitFor(() => {
      expect(engineView.container.textContent).toContain("321-654");
    });
    // Unmount PairThisDevicePanel while EngineProvider stays mounted (as on route leave).
    engineView.rerender(
      <Wrapper2>
        <Probe />
      </Wrapper2>,
    );
    await waitFor(() => {
      expect(cancelledA2).toEqual(["pair-origin-a2"]);
    });
    engineView.unmount();
  } finally {
    await harnessA.client.close();
    await harnessA2.client.close();
  }
});

test("useBillingHistory, useCancelSubscription, and useCalendarSearch route through EngineClient", async () => {
  const billingOps: string[] = [];
  let calendarQueries = 0;

  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "queryCalendarDetailed") {
        calendarQueries += 1;
        return {
          kind: "calendarDetailed",
          result: {
            items: [
              {
                allDay: false,
                calendarColor: "#22aa88",
                canWrite: true,
                category: "event",
                containerId: "cal-c1",
                documentId: "doc-cal-1",
                documentKind: "calendar",
                documentTitle: "Work",
                endDate: "2026-06-01",
                endTime: "10:00",
                exdates: [],
                itemKey: "ev:1",
                localId: "cal-doc-1",
                location: "Café Central",
                notes: "Discuss quarterly plan",
                repeat: "weekdays",
                repeatInterval: 1,
                repeatRule: null,
                repeatUntil: null,
                rowId: "row-1",
                startDate: "2026-06-01",
                startTime: "09:00",
                timeZone: "UTC",
                title: "Quarterly Sync",
                updatedAt: "2026-05-01T00:00:00Z",
              },
            ],
            sources: [],
            unhydratedDocumentCount: 0,
          },
        };
      }
      return { kind: "syncStatus", status: makeBaseSyncStatus() };
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation === "billing") {
        const action = String(readRecordField(input, "action") ?? "");
        billingOps.push(action);
        if (action === "getHistory") {
          return {
            data: {
              entries: [
                {
                  activeSeatCount: 1,
                  billingReason: "subscription_create",
                  category: "lifecycle",
                  currency: "usd",
                  environment: "production",
                  eventType: "subscription_created",
                  id: "hist-1",
                  interval: "month",
                  intervalCount: 1,
                  invoiceId: null,
                  occurredAt: "2026-05-01T00:00:00Z",
                  outcome: "applied",
                  periodEndsAt: null,
                  periodStartsAt: null,
                  priceId: "price-1",
                  productId: null,
                  provider: "stripe",
                  seatCount: 1,
                  seatDelta: 1,
                  subscriptionId: "sub-1",
                  totalAmount: 1000,
                  totalCurrency: "usd",
                  transactionId: null,
                  unitAmount: 1000,
                },
              ],
              organizationId: "org-bill-1",
            },
            ok: true,
          };
        }
        if (action === "cancelStripeSubscription") {
          return { data: { cancelAt: 1782864000 }, ok: true };
        }
      }
      return { data: {}, ok: true };
    },
  });

  const captured: {
    calSearch: ReturnType<typeof useCalendarSearch> | null;
    cancelState: ReturnType<typeof useCancelSubscription> | null;
    historyState: ReturnType<typeof useBillingHistory> | null;
    host: EngineHostContextValue | null;
  } = { calSearch: null, cancelState: null, historyState: null, host: null };
  let refreshed = 0;

  function Probe() {
    captured.host = useOptionalEngineHost();
    return null;
  }

  function Harness() {
    const tearleads = useTearleads();
    captured.historyState = useBillingHistory("org-bill-1", true);
    captured.cancelState = useCancelSubscription({
      organizationId: "org-bill-1",
      refresh: async () => {
        refreshed += 1;
      },
      userId: "user-bill-1",
    });
    captured.calSearch = useCalendarSearch({
      calendarColorByLocalId: EMPTY_COLOR_MAP,
      categories: EVENT_CATEGORIES,
      containersReady: true,
      currentOrganizationId: "org-bill-1",
      domainScope: tearleads.domainScope,
      hiddenCalendarIds: EMPTY_STRINGS,
      refreshRevision: 0,
      todayIso: "2026-06-01",
      trashContainerIds: EMPTY_STRINGS,
      visibleForeignSystemContainerNames: EMPTY_STRINGS,
      visibleSystemSlotList: EMPTY_STRINGS,
    });
    return null;
  }

  const Wrapper = makeWrapper({
    createEngineClient: async () => harness.client,
  });

  try {
    const view = render(
      <Wrapper>
        <Probe />
      </Wrapper>,
    );
    await act(async () => {
      await captured.host?.open({
        dbName: "db-bill",
        key: "",
        persistence: "memory",
        scopeKey: "db-bill",
      });
    });
    view.rerender(
      <Wrapper>
        <Probe />
        <Harness />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(captured.historyState?.entries).toHaveLength(1);
    });
    expect(billingOps).toContain("getHistory");

    await act(async () => {
      captured.cancelState?.ask();
    });
    await act(async () => {
      captured.cancelState?.confirm();
    });
    await waitFor(() => {
      expect(refreshed).toBe(1);
    });
    expect(billingOps).toContain("cancelStripeSubscription");

    await act(async () => {
      captured.calSearch?.setQuery("cafe");
    });
    await waitFor(() => {
      expect(captured.calSearch?.displayed.totalCount).toBe(1);
    });
    expect(calendarQueries).toBeGreaterThanOrEqual(1);
    expect(captured.calSearch?.displayed.items[0]?.title).toBe(
      "Quarterly Sync",
    );
  } finally {
    await harness.client.close();
  }
});
