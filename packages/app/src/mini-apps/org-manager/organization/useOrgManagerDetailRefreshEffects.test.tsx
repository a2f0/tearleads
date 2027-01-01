import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import type {
  GroupDetailsEffectKey,
  GroupDetailsRefreshOptions,
  RefreshBehaviorOptions,
} from "../refresh";
import {
  type LeaveRequestDirectory,
  useOrgManagerDetailRefreshEffects,
} from "./useOrgManagerDetailRefreshEffects";

afterEach(() => cleanup());

type ProbeProps = Parameters<typeof useOrgManagerDetailRefreshEffects>[0];

function DetailRefreshProbe(props: ProbeProps) {
  useOrgManagerDetailRefreshEffects(props);
  return null;
}

/** Group A and user A selected with the groups open, and every load they start. */
function renderProbe(initial: Partial<ProbeProps>, strict = false) {
  const grantLoads: Array<RefreshBehaviorOptions | undefined> = [];
  const groupLoads: Array<string | null> = [];
  const userLoads: Array<{
    options: GroupDetailsRefreshOptions | undefined;
    userId: string | null;
  }> = [];
  let props: ProbeProps = {
    directory: null,
    readModelCursor: "cursor-1",
    refreshGrants: async (options) => {
      grantLoads.push(options);
    },
    refreshSelectedGroupDetails: async (groupId) => {
      groupLoads.push(groupId);
    },
    refreshSelectedUserDetail: async (userId, options) => {
      userLoads.push({ options, userId });
    },
    selectedGroupAvailable: true,
    selectedGroupId: "group-a",
    selectedGroupStateHash: "state-a",
    selectedUserId: "user-a",
    skippedGroupDetailsEffectRef: { current: null },
    view: "groups",
    ...initial,
  };
  const view = render(
    <DetailRefreshProbe {...props} />,
    strict ? { wrapper: StrictMode } : undefined,
  );
  return {
    grantLoads,
    groupLoads,
    /** Changes what is given and keeps the rest as it was. */
    show: (next: Partial<ProbeProps>) => {
      props = { ...props, ...next };
      act(() => view.rerender(<DetailRefreshProbe {...props} />));
    },
    userLoads,
  };
}

test("retained selections load details only in their visible view", () => {
  const probe = renderProbe({ view: "grants" });
  const loadedUserIds = () => probe.userLoads.map(({ userId }) => userId);

  probe.show({
    selectedGroupId: "group-b",
    selectedUserId: "user-b",
    view: "usage",
  });
  expect(probe.groupLoads).toEqual([]);
  expect(loadedUserIds()).toEqual([]);

  probe.show({ view: "groups" });
  expect(probe.groupLoads).toEqual(["group-b"]);
  expect(loadedUserIds()).toEqual([]);

  probe.show({
    selectedGroupId: "group-c",
    selectedUserId: "user-c",
    view: "directory",
  });
  expect(probe.groupLoads).toEqual(["group-b"]);
  expect(loadedUserIds()).toEqual(["user-c"]);
});

test("a manual group refresh skip is consumed only when groups are visible", () => {
  const skippedGroupDetailsEffectRef: {
    current: GroupDetailsEffectKey | null;
  } = { current: { groupId: "group-a", stateHash: "state-a" } };
  const { groupLoads, show } = renderProbe({
    skippedGroupDetailsEffectRef,
    view: "organization",
  });

  expect(groupLoads).toEqual([]);
  expect(skippedGroupDetailsEffectRef.current).toEqual({
    groupId: "group-a",
    stateHash: "state-a",
  });

  show({ view: "groups" });
  expect(groupLoads).toEqual([]);
  expect(skippedGroupDetailsEffectRef.current).toBeNull();

  show({ selectedGroupStateHash: "state-b" });
  expect(groupLoads).toEqual(["group-a"]);
});

test("a cold group deep link loads once its group arrives in the snapshot", () => {
  const { groupLoads, show } = renderProbe({
    selectedGroupAvailable: false,
    selectedUserId: null,
  });
  expect(groupLoads).toEqual([]);

  show({ selectedGroupAvailable: true });
  expect(groupLoads).toEqual(["group-a"]);
});

test("a reconciled membership state reloads a retained group", () => {
  const { groupLoads, show } = renderProbe({
    selectedGroupStateHash: "state-1",
    selectedUserId: null,
  });
  expect(groupLoads).toEqual(["group-a"]);

  show({ selectedGroupStateHash: "state-2" });
  expect(groupLoads).toEqual(["group-a", "group-a"]);

  show({ selectedGroupStateHash: "state-2" });
  expect(groupLoads).toEqual(["group-a", "group-a"]);
});

test("a skip for an older state does not hide reconciled members", () => {
  const skippedGroupDetailsEffectRef = {
    current: { groupId: "group-a", stateHash: "state-1" },
  };
  const { groupLoads } = renderProbe({
    selectedGroupStateHash: "state-2",
    selectedUserId: null,
    skippedGroupDetailsEffectRef,
  });

  expect(groupLoads).toEqual(["group-a"]);
  expect(skippedGroupDetailsEffectRef.current).toBeNull();
});

test("cursor advancement repaints local details without reloading group policy", () => {
  const { grantLoads, groupLoads, show, userLoads } = renderProbe({});
  const quiet = { clearError: false, manageLoading: false };
  const loadedUserIds = () => userLoads.map(({ userId }) => userId);

  expect(groupLoads).toEqual(["group-a"]);
  expect(grantLoads).toEqual([quiet]);

  show({ readModelCursor: "cursor-2" });
  expect(groupLoads).toEqual(["group-a"]);
  expect(grantLoads).toEqual([quiet, quiet]);

  show({ selectedGroupId: null });
  expect(grantLoads).toHaveLength(2);

  show({ selectedGroupId: "group-a", view: "directory" });
  expect(loadedUserIds()).toEqual(["user-a"]);

  show({ readModelCursor: "cursor-3" });
  expect(loadedUserIds()).toEqual(["user-a", "user-a"]);
});

test("cursor updates on directory refresh selected user quietly and skip when no user is selected", () => {
  const { show, userLoads } = renderProbe({
    selectedGroupAvailable: false,
    selectedGroupId: null,
    selectedGroupStateHash: null,
    view: "directory",
  });
  expect(userLoads).toEqual([{ options: undefined, userId: "user-a" }]);

  // Cursor-only sync update runs quietly without flipping loadingUserDetail.
  show({ readModelCursor: "cursor-2" });
  expect(userLoads).toEqual([
    { options: undefined, userId: "user-a" },
    {
      options: { clearError: true, manageLoading: false },
      userId: "user-a",
    },
  ]);

  // Deselecting clears once; subsequent cursor updates with null user do not re-run.
  show({ selectedUserId: null });
  expect(userLoads).toHaveLength(3);
  expect(userLoads[2]).toEqual({ options: undefined, userId: null });

  show({ readModelCursor: "cursor-3" });
  expect(userLoads).toHaveLength(3);
});

test("an open member shows a leave request that was checked after the directory was read", () => {
  const directory = (requestedAt: string | null): LeaveRequestDirectory => ({
    users: [
      { leaveRequest: requestedAt ? { requestedAt } : null, userId: "user-a" },
    ],
  });
  const { show, userLoads } = renderProbe({
    directory: directory(null),
    selectedGroupAvailable: false,
    selectedGroupId: null,
    selectedGroupStateHash: null,
    view: "directory",
  });
  const quiet = () =>
    userLoads.map(({ options }) => options?.manageLoading === false);

  show({ directory: directory(null) });
  expect(quiet()).toEqual([false]);
  show({ directory: directory("2026-12-19T00:00:00.000Z") });
  expect(quiet()).toEqual([false, true]);
});

test("StrictMode double-effect mount keeps the initial directory load foreground", () => {
  const { userLoads } = renderProbe(
    {
      directory: { users: [{ leaveRequest: null, userId: "user-a" }] },
      selectedGroupAvailable: false,
      selectedGroupId: null,
      selectedGroupStateHash: null,
      view: "directory",
    },
    true,
  );

  expect(userLoads.map(({ options }) => options)).toEqual([
    undefined,
    undefined,
  ]);
});
