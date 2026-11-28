import { afterEach, expect, mock, test } from "bun:test";
import type { OrganizationBilling } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useOrganizationBillingState } from "./BillingProvider";

afterEach(() => cleanup());

function snapshot(
  overrides: Partial<OrganizationBilling> = {},
): OrganizationBilling {
  return {
    activeMemberCount: 1,
    assignedSeatCount: 1,
    assignedUserIds: ["user-1"],
    canCancelDirectly: true,
    currentPeriodEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
    currentPeriodStartsAt: new Date().toISOString(),
    currentUserHasSyncSeat: true,
    disabledAt: null,
    organizationId: "org-1",
    pendingSeatCount: null,
    provider: "revenuecat",
    purgeAfter: null,
    seatCount: 1,
    status: "active",
    subscriptionSource: "stripe",
    trialEndsAt: null,
    ...overrides,
  };
}

const noopLogError = () => undefined;

test("retains the last valid billing snapshot for the same org when a refresh fails", async () => {
  const active = snapshot();
  let calls = 0;
  const loadBilling = mock(() => {
    calls += 1;
    return calls === 1
      ? Promise.resolve(active)
      : Promise.reject(new Error("transient 503"));
  });
  const client = {
    network: { online: true },
    organizations: {
      loadBilling,
      startTrial: () => Promise.resolve(null),
    },
  };
  const { result } = renderHook(() =>
    useOrganizationBillingState(client, "org-1", noopLogError),
  );
  await waitFor(() => expect(result.current.billing).toEqual(active));

  await act(async () => {
    await result.current.refresh();
  });

  expect(result.current.billing).toEqual(active);
  expect(result.current.loading).toBe(false);
  expect(result.current.error).not.toBeNull();
});
