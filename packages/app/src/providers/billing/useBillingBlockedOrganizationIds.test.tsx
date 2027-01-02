import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type OrganizationBilling,
  SyncBillingGate,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { stubBillingEngine } from "../../../test/helpers/billing/billingEngine";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  useBillingBlockedOrganizationIds,
  useOutsideLapsedOrganizationIds,
} from "./useBillingBlockedOrganizationIds";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

function billing(
  organizationId: string,
  status: OrganizationBilling["status"],
): OrganizationBilling {
  return {
    activeMemberCount: 1,
    assignedSeatCount: 1,
    assignedUserIds: ["user-1"],
    canCancelDirectly: false,
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    currentUserHasSyncSeat: true,
    disabledAt: null,
    organizationId,
    pendingSeatCount: null,
    provider: null,
    purgeAfter: null,
    seatCount: 1,
    status,
    subscriptionSource: null,
    trialEndsAt: null,
  };
}

test("useBillingBlockedOrganizationIds combines active org block with lapsed outside orgs and excludes free local orgs", async () => {
  const gate = new SyncBillingGate();
  spies.push(
    stubBillingEngine({
      getStatus: ({ organizationId }) => ({
        billing: billing(
          organizationId,
          organizationId === "lapsed-org" ? "disabled" : "local",
        ),
      }),
    }),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      syncBillingGate: gate,
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );

  const { result } = renderHook(() =>
    useBillingBlockedOrganizationIds({
      activeBillingBlockedOrganizationId: "active-org",
      activeOrganizationId: "active-org",
      identityKey: "user-1",
    }),
  );

  expect(Array.from(result.current)).toEqual(["active-org"]);

  act(() => {
    gate.notifyPaymentRequired("lapsed-org");
    gate.notifyPaymentRequired("free-local-org");
  });

  await waitFor(() => expect(result.current.has("lapsed-org")).toBe(true));
  expect(result.current.has("active-org")).toBe(true);
  expect(result.current.has("free-local-org")).toBe(false);
});

test("useOutsideLapsedOrganizationIds drops stale responses across A -> B -> A session switches and resets on logout", async () => {
  const gate = new SyncBillingGate();
  const resolvers: Array<(value: OrganizationBilling | null) => void> = [];
  const { result, rerender } = renderHook(
    (props: { identityKey: string | null }) =>
      useOutsideLapsedOrganizationIds({
        activeOrganizationId: "active-org",
        gate,
        identityKey: props.identityKey,
        loadBilling: () =>
          new Promise<OrganizationBilling | null>((resolve) => {
            resolvers.push(resolve);
          }),
      }),
    { initialProps: { identityKey: "user-a" as string | null } },
  );

  act(() => gate.notifyPaymentRequired("other-org"));
  await waitFor(() => expect(resolvers).toHaveLength(1));

  rerender({ identityKey: "user-b" });
  await waitFor(() => expect(resolvers).toHaveLength(2));
  rerender({ identityKey: "user-a" });
  await waitFor(() => expect(resolvers).toHaveLength(3));

  await act(async () => {
    resolvers[2]?.(billing("other-org", "disabled"));
    resolvers[0]?.(billing("other-org", "local"));
  });
  expect(result.current).toEqual(["other-org"]);

  rerender({ identityKey: null });
  expect(result.current).toEqual([]);
});

test("an organization that was blocked before there was an engine is read once there is one", async () => {
  const gate = new SyncBillingGate();
  const read = async (organizationId: string) =>
    billing(organizationId, "disabled");
  const { result, rerender } = renderHook(
    (props: { loadBilling: typeof read | null }) =>
      useOutsideLapsedOrganizationIds({
        activeOrganizationId: "active-org",
        gate,
        identityKey: "user-1",
        loadBilling: props.loadBilling,
      }),
    { initialProps: { loadBilling: null as typeof read | null } },
  );
  act(() => gate.notifyPaymentRequired("lapsed-org"));
  await act(async () => undefined);
  expect(result.current).toEqual([]);

  rerender({ loadBilling: read });
  await waitFor(() => expect(result.current).toEqual(["lapsed-org"]));
});

test("two consumers sharing one SyncBillingGate trigger only a single billing fetch per blocked org", async () => {
  const gate = new SyncBillingGate();
  let reads = 0;
  const loadBilling = async (organizationId: string) => {
    reads += 1;
    return billing(organizationId, "disabled");
  };

  const first = renderHook(() =>
    useOutsideLapsedOrganizationIds({
      activeOrganizationId: "active-org",
      gate,
      identityKey: "user-1",
      loadBilling,
    }),
  );
  const second = renderHook(() =>
    useOutsideLapsedOrganizationIds({
      activeOrganizationId: "active-org",
      gate,
      identityKey: "user-1",
      loadBilling,
    }),
  );

  act(() => gate.notifyPaymentRequired("shared-lapsed-org"));

  await waitFor(() =>
    expect(first.result.current).toEqual(["shared-lapsed-org"]),
  );
  await waitFor(() =>
    expect(second.result.current).toEqual(["shared-lapsed-org"]),
  );
  expect(reads).toBe(1);
});
