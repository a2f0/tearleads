import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type {
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/engine/mockEngineClient";
import * as IdentityEngine from "../../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { useOrganizationSyncChoices } from "./useOrganizationSyncChoices";

afterEach(() => {
  cleanup();
  mock.restore();
});

const ORGANIZATION_ID = "org-shared";

function membership(leaveRequestedAt: string | null): OrganizationMembership {
  return {
    isPersonalOrganizationOwner: false,
    leaveRequestedAt,
    organizationId: ORGANIZATION_ID,
    syncPaused: false,
  };
}

function runtimeIn(domainScope: object): RuntimeSnapshot {
  return {
    auth: { isAuthenticated: true },
    infra: { dbStatus: "ready" },
    state: { domainScope, online: true },
    util: { logError: () => undefined },
  } as unknown as RuntimeSnapshot;
}

/** An engine whose server lists these memberships, until the test ends. */
function stubMemberships(list: OrganizationMembership[]) {
  const listeners = new Set<(list: OrganizationMembership[]) => void>();
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    createMockEngineClient().client,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    {} as ReturnType<typeof TearleadsProvider.useTearleads>,
  );
  spyOn(engineWorkflows, "listEngineOrgSyncPauses").mockResolvedValue(
    new Set(),
  );
  spyOn(engineWorkflows, "subscribeEngineUserOrganizations").mockImplementation(
    (_client, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  );
  spyOn(engineWorkflows, "refreshEngineUserOrganizations").mockImplementation(
    async () => {
      for (const listener of listeners) listener(list);
      return list;
    },
  );
}

test("a leave request that settles after an identity switch changes nothing", async () => {
  let settleLeave: (result: OrganizationLeaveRequestResult) => void = () => {};
  stubMemberships([membership(null)]);
  spyOn(
    engineWorkflows,
    "setEngineOrganizationLeaveRequested",
  ).mockImplementation(
    () =>
      new Promise((resolve) => {
        settleLeave = resolve;
      }),
  );
  let runtime = runtimeIn({});
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () => runtime,
  );

  const view = renderHook(() => useOrganizationSyncChoices());
  await waitFor(() => expect(view.result.current.memberships).not.toBeNull());

  // The first identity asks to leave; its response is still in flight when
  // the session switches to another identity.
  let pending: Promise<void> = Promise.resolve();
  act(() => {
    pending = view.result.current.setLeaveRequested(ORGANIZATION_ID, true);
  });
  runtime = runtimeIn({});
  view.rerender();
  await waitFor(() => expect(view.result.current.memberships).not.toBeNull());

  await act(async () => {
    settleLeave({
      membership: membership("2026-10-22T12:00:00.000Z"),
      status: "updated",
    });
    await pending;
  });

  expect(
    view.result.current.memberships?.get(ORGANIZATION_ID)?.leaveRequestedAt,
  ).toBeNull();
  expect(view.result.current.changingOrganizationId).toBeNull();
});

test("ignores synchronous concurrent membership changes while one is in flight", async () => {
  let settle: (result: OrganizationSyncPauseResult) => void = () => {};
  stubMemberships([]);
  const pause = spyOn(
    engineWorkflows,
    "setEngineOrgSyncPause",
  ).mockImplementation(
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
    runtimeIn({}),
  );

  const view = renderHook(() => useOrganizationSyncChoices());
  let first: Promise<void> = Promise.resolve();
  let second: Promise<void> = Promise.resolve();
  act(() => {
    first = view.result.current.setSyncPaused(ORGANIZATION_ID, true);
    second = view.result.current.setSyncPaused(ORGANIZATION_ID, false);
  });
  expect(pause).toHaveBeenCalledTimes(1);

  await act(async () => {
    settle({ membership: membership(null), status: "updated" });
    await Promise.all([first, second]);
  });
  expect(view.result.current.changingOrganizationId).toBeNull();
});
