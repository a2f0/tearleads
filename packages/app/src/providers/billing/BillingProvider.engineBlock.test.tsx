import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type EngineClient,
  type OrganizationBilling,
  SyncBillingGate,
} from "@tearleads/client-sdk";
import * as EngineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import * as CryptoSessionProvider from "../crypto/CryptoSessionProvider";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import { LogProvider } from "../logging/LogProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { BillingProvider, useOrganizationBilling } from "./BillingProvider";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const ACTIVE: OrganizationBilling = {
  activeMemberCount: 1,
  assignedSeatCount: 1,
  assignedUserIds: ["user-1"],
  canCancelDirectly: false,
  currentPeriodEndsAt: null,
  currentPeriodStartsAt: null,
  currentUserHasSyncSeat: true,
  disabledAt: null,
  organizationId: "org-1",
  pendingSeatCount: null,
  provider: null,
  purgeAfter: null,
  seatCount: 1,
  status: "active",
  subscriptionSource: null,
  trialEndsAt: null,
};
const LAPSED: OrganizationBilling = { ...ACTIVE, status: "disabled" };

function Standing() {
  const { refresh, view } = useOrganizationBilling();
  return (
    <button onClick={() => void refresh()} type="button">
      {view === null ? "unknown" : view.canSync ? "can sync" : "blocked"}
    </button>
  );
}

/** The provider over a real gate and an engine whose refusals the test sends. */
function renderProvider(
  overrideRead?: (
    readNumber: number,
    served: OrganizationBilling,
  ) => Promise<OrganizationBilling> | null,
) {
  let served = ACTIVE;
  let reads = 0;
  const listeners = new Set<(organizationId: string) => void>();
  const mockEngine = createMockEngineClient();
  const client: EngineClient = {
    ...mockEngine.client,
    onPaymentRequired: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const gate = new SyncBillingGate();
  const engineSpy = spyOn(UseIdentityEngineClient, "useIdentityEngineClient");
  engineSpy.mockReturnValue(client);
  spies.push(
    engineSpy,
    spyOn(EngineWorkflows, "loadEngineBilling").mockImplementation(async () => {
      reads += 1;
      const custom = overrideRead?.(reads, served);
      return custom ? await custom : { ...served };
    }),
    spyOn(CryptoSessionProvider, "useCryptoSession").mockReturnValue({
      isAuthenticated: true,
      organizationId: "org-1",
    } as ReturnType<typeof CryptoSessionProvider.useCryptoSession>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: true },
      syncBillingGate: gate,
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
  const tree = () => (
    <BillingProvider>
      <Standing />
    </BillingProvider>
  );
  const view = render(tree(), { wrapper: LogProvider });
  const standing = () => view.getByRole("button");
  /** Acts, then waits for the billing read that this leads to. */
  const andRead = async (action: () => void) => {
    const before = reads;
    await act(async () => action());
    await waitFor(() => expect(reads).toBe(before + 1));
  };
  const swapEngine = () => {
    engineSpy.mockReturnValue({ ...client });
    view.rerender(tree());
  };
  return {
    gate,
    listeners,
    reads: () => reads,
    recheck: () => andRead(() => standing().click()),
    refuse: (organizationId: string) =>
      act(async () => {
        for (const listener of listeners) listener(organizationId);
      }),
    refuseAndRead: () =>
      andRead(() => {
        for (const listener of listeners) listener("org-1");
      }),
    resets: () =>
      mockEngine.dispatched.filter(
        ({ method, resetBackoff }) =>
          method === "syncNow" && resetBackoff === true,
      ).length,
    /** Another engine takes over, as after a restart. */
    restartEngine: () => andRead(swapEngine),
    serve: (billing: OrganizationBilling) => {
      served = billing;
    },
    standing,
    swapEngine: () =>
      act(async () => {
        swapEngine();
      }),
    view,
  };
}

test("a refusal that the engine hears shows the lapse, and paying wakes sync", async () => {
  const provider = renderProvider();
  await waitFor(() => expect(provider.standing().textContent).toBe("can sync"));

  provider.serve(LAPSED);
  await provider.refuseAndRead();
  await waitFor(() => expect(provider.standing().textContent).toBe("blocked"));
  expect(provider.gate.isBlockedForOrganization("org-1")).toBe(true);
  expect(provider.resets()).toBe(0);

  provider.serve(ACTIVE);
  await provider.recheck();
  await waitFor(() => expect(provider.resets()).toBe(1));
  expect(provider.gate.isBlocked).toBe(false);

  // A second lapse is answered like the first.
  provider.serve(LAPSED);
  await provider.refuseAndRead();
  await waitFor(() => expect(provider.standing().textContent).toBe("blocked"));
  provider.serve(ACTIVE);
  await provider.recheck();
  await waitFor(() => expect(provider.resets()).toBe(2));
});

test("a refusal for another organization is kept without a read of the active one", async () => {
  const provider = renderProvider();
  await waitFor(() => expect(provider.reads()).toBe(1));
  await provider.refuse("org-2");
  expect(provider.gate.listBlocksOutsideOrganization("org-1")).toEqual([
    "org-2",
  ]);
  expect(provider.reads()).toBe(1);

  provider.view.unmount();
  expect(provider.listeners.size).toBe(0);
});

// Each reset makes the engine send at once. If every refusal earned one, the
// device and the server would answer each other without a pause.
test("a server that keeps refusing a paid organization cannot reset the engine's waits again and again", async () => {
  const provider = renderProvider();
  await waitFor(() => expect(provider.standing().textContent).toBe("can sync"));
  for (let refusal = 0; refusal < 4; refusal += 1) {
    await provider.refuseAndRead();
    await waitFor(() => expect(provider.gate.isBlocked).toBe(false));
  }
  expect(provider.resets()).toBe(1);

  await provider.restartEngine();
  await provider.refuseAndRead();
  await waitFor(() => expect(provider.resets()).toBe(2));
});

test("a refusal arriving before the initial active effect flushes is not cleared by the stale snapshot", async () => {
  const firstRead = Promise.withResolvers<OrganizationBilling>();
  const provider = renderProvider((readNumber) =>
    readNumber === 1 ? firstRead.promise : null,
  );
  expect(provider.standing().textContent).toBe("unknown");

  let observedActiveCommit = false;
  const observer = new MutationObserver(() => {
    if (provider.standing().textContent !== "can sync") return;
    observedActiveCommit = true;
    observer.disconnect();
    provider.serve(LAPSED);
    for (const listener of provider.listeners) listener("org-1");
  });
  observer.observe(provider.standing(), {
    characterData: true,
    childList: true,
    subtree: true,
  });

  try {
    firstRead.resolve({ ...ACTIVE });
    await waitFor(() => expect(observedActiveCommit).toBe(true));
    await waitFor(() =>
      expect(provider.standing().textContent).toBe("blocked"),
    );
    await act(async () => {});
  } finally {
    observer.disconnect();
  }

  expect(provider.gate.isBlockedForOrganization("org-1")).toBe(true);
  expect(provider.resets()).toBe(0);
});

test("restarting the engine while a 402 refetch is in flight does not clear the block with the stale snapshot", async () => {
  const pendingReads: Array<
    ReturnType<typeof Promise.withResolvers<OrganizationBilling>>
  > = [];
  const provider = renderProvider((readNumber) => {
    if (readNumber === 1) return null;
    const deferred = Promise.withResolvers<OrganizationBilling>();
    pendingReads.push(deferred);
    return deferred.promise;
  });
  await waitFor(() => expect(provider.standing().textContent).toBe("can sync"));
  await act(async () => {});

  provider.serve(LAPSED);
  await provider.refuseAndRead();
  expect(provider.gate.isBlockedForOrganization("org-1")).toBe(true);

  await provider.swapEngine();
  expect(provider.gate.isBlockedForOrganization("org-1")).toBe(true);
  expect(provider.resets()).toBe(0);

  await act(async () => {
    for (const deferred of pendingReads) deferred.resolve({ ...LAPSED });
  });
  await waitFor(() => expect(provider.standing().textContent).toBe("blocked"));
  expect(provider.gate.isBlockedForOrganization("org-1")).toBe(true);
  expect(provider.resets()).toBe(0);
});
