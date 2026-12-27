import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import type {
  GroupDetailsEffectKey,
  GroupDetailsRefreshOptions,
  RefreshBehaviorOptions,
} from "../refresh";
import type { OrgManagerView } from "../routes";
import {
  type LeaveRequestDirectory,
  useOrgManagerDetailRefreshEffects,
} from "./useOrgManagerDetailRefreshEffects";

afterEach(() => cleanup());

interface DetailRefreshProbeProps {
  readonly directory?: LeaveRequestDirectory | null;
  readonly readModelCursor: string | null;
  readonly refreshGrants: (options?: RefreshBehaviorOptions) => Promise<void>;
  readonly refreshSelectedGroupDetails: (
    groupId: string | null,
  ) => Promise<void>;
  readonly refreshSelectedUserDetail: (
    userId: string | null,
    options?: GroupDetailsRefreshOptions,
  ) => Promise<void>;
  readonly selectedGroupAvailable: boolean;
  readonly selectedGroupId: string | null;
  readonly selectedGroupStateHash: string | null;
  readonly selectedUserId: string | null;
  readonly skippedGroupDetailsEffectRef: {
    current: GroupDetailsEffectKey | null;
  };
  readonly view: OrgManagerView;
}

function DetailRefreshProbe(props: DetailRefreshProbeProps) {
  useOrgManagerDetailRefreshEffects({ directory: null, ...props });
  return null;
}

test("retained selections load details only in their visible view", () => {
  const groupLoads: Array<string | null> = [];
  const userLoads: Array<string | null> = [];
  const skippedGroupDetailsEffectRef = { current: null };
  const stableProps = {
    readModelCursor: "cursor-1",
    refreshGrants: async () => {},
    refreshSelectedGroupDetails: async (groupId: string | null) => {
      groupLoads.push(groupId);
    },
    refreshSelectedUserDetail: async (userId: string | null) => {
      userLoads.push(userId);
    },
    skippedGroupDetailsEffectRef,
    selectedGroupAvailable: true,
    selectedGroupStateHash: "state-a",
  };
  const view = render(
    <DetailRefreshProbe
      {...stableProps}
      selectedGroupId="group-a"
      selectedUserId="user-a"
      view="grants"
    />,
  );

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        selectedGroupId="group-b"
        selectedUserId="user-b"
        view="usage"
      />,
    );
  });
  expect(groupLoads).toEqual([]);
  expect(userLoads).toEqual([]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        selectedGroupId="group-b"
        selectedUserId="user-b"
        view="groups"
      />,
    );
  });
  expect(groupLoads).toEqual(["group-b"]);
  expect(userLoads).toEqual([]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        selectedGroupId="group-c"
        selectedUserId="user-c"
        view="directory"
      />,
    );
  });
  expect(groupLoads).toEqual(["group-b"]);
  expect(userLoads).toEqual(["user-c"]);
});

test("a manual group refresh skip is consumed only when groups are visible", () => {
  const groupLoads: Array<string | null> = [];
  const skippedGroupDetailsEffectRef: {
    current: GroupDetailsEffectKey | null;
  } = { current: { groupId: "group-a", stateHash: "state-a" } };
  const stableProps = {
    readModelCursor: "cursor-1",
    refreshGrants: async () => {},
    refreshSelectedGroupDetails: async (groupId: string | null) => {
      groupLoads.push(groupId);
    },
    refreshSelectedUserDetail: async (_userId: string | null) => undefined,
    selectedGroupId: "group-a",
    selectedGroupStateHash: "state-a",
    selectedUserId: "user-a",
    selectedGroupAvailable: true,
    skippedGroupDetailsEffectRef,
  };
  const view = render(
    <DetailRefreshProbe {...stableProps} view="organization" />,
  );

  expect(groupLoads).toEqual([]);
  expect(skippedGroupDetailsEffectRef.current).toEqual({
    groupId: "group-a",
    stateHash: "state-a",
  });

  act(() => {
    view.rerender(<DetailRefreshProbe {...stableProps} view="groups" />);
  });
  expect(groupLoads).toEqual([]);
  expect(skippedGroupDetailsEffectRef.current).toBeNull();

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        selectedGroupStateHash="state-b"
        view="groups"
      />,
    );
  });
  expect(groupLoads).toEqual(["group-a"]);
});

test("a cold group deep link loads once its group arrives in the snapshot", () => {
  const groupLoads: Array<string | null> = [];
  const skippedGroupDetailsEffectRef = { current: null };
  const refreshSelectedGroupDetails = async (nextGroupId: string | null) => {
    groupLoads.push(nextGroupId);
  };
  const stableProps = {
    readModelCursor: "cursor-1",
    refreshGrants: async () => {},
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail: async () => {},
    selectedGroupId: "group-a",
    selectedGroupStateHash: "state-a",
    selectedUserId: null,
    skippedGroupDetailsEffectRef,
    view: "groups" as const,
  };
  const view = render(
    <DetailRefreshProbe {...stableProps} selectedGroupAvailable={false} />,
  );

  expect(groupLoads).toEqual([]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe {...stableProps} selectedGroupAvailable />,
    );
  });
  expect(groupLoads).toEqual(["group-a"]);
});

test("a reconciled membership state reloads a retained group", () => {
  const groupLoads: Array<string | null> = [];
  const stableProps = {
    readModelCursor: "cursor-1",
    refreshGrants: async () => {},
    refreshSelectedGroupDetails: async (groupId: string | null) => {
      groupLoads.push(groupId);
    },
    refreshSelectedUserDetail: async () => {},
    selectedGroupAvailable: true,
    selectedGroupId: "group-a",
    selectedUserId: null,
    skippedGroupDetailsEffectRef: { current: null },
    view: "groups" as const,
  };
  const view = render(
    <DetailRefreshProbe {...stableProps} selectedGroupStateHash="state-1" />,
  );

  expect(groupLoads).toEqual(["group-a"]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe {...stableProps} selectedGroupStateHash="state-2" />,
    );
  });
  expect(groupLoads).toEqual(["group-a", "group-a"]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe {...stableProps} selectedGroupStateHash="state-2" />,
    );
  });
  expect(groupLoads).toEqual(["group-a", "group-a"]);
});

test("a skip for an older state does not hide reconciled members", () => {
  const groupLoads: Array<string | null> = [];
  const skippedGroupDetailsEffectRef = {
    current: { groupId: "group-a", stateHash: "state-1" },
  };

  render(
    <DetailRefreshProbe
      readModelCursor="cursor-1"
      refreshGrants={async () => {}}
      refreshSelectedGroupDetails={async (groupId) => {
        groupLoads.push(groupId);
      }}
      refreshSelectedUserDetail={async () => {}}
      selectedGroupAvailable
      selectedGroupId="group-a"
      selectedGroupStateHash="state-2"
      selectedUserId={null}
      skippedGroupDetailsEffectRef={skippedGroupDetailsEffectRef}
      view="groups"
    />,
  );

  expect(groupLoads).toEqual(["group-a"]);
  expect(skippedGroupDetailsEffectRef.current).toBeNull();
});

test("cursor advancement repaints local details without reloading group policy", () => {
  const groupLoads: Array<string | null> = [];
  const grantLoads: Array<RefreshBehaviorOptions | undefined> = [];
  const userLoads: Array<string | null> = [];
  const stableProps = {
    refreshGrants: async (options?: RefreshBehaviorOptions) => {
      grantLoads.push(options);
    },
    refreshSelectedGroupDetails: async (groupId: string | null) => {
      groupLoads.push(groupId);
    },
    refreshSelectedUserDetail: async (userId: string | null) => {
      userLoads.push(userId);
    },
    selectedGroupAvailable: true,
    selectedGroupId: "group-a",
    selectedGroupStateHash: "state-1",
    selectedUserId: "user-a",
    skippedGroupDetailsEffectRef: { current: null },
  };
  const view = render(
    <DetailRefreshProbe
      {...stableProps}
      readModelCursor="cursor-1"
      view="groups"
    />,
  );

  expect(groupLoads).toEqual(["group-a"]);
  expect(grantLoads).toEqual([{ clearError: false, manageLoading: false }]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-2"
        view="groups"
      />,
    );
  });
  expect(groupLoads).toEqual(["group-a"]);
  expect(grantLoads).toEqual([
    { clearError: false, manageLoading: false },
    { clearError: false, manageLoading: false },
  ]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-2"
        selectedGroupId={null}
        view="groups"
      />,
    );
  });
  expect(grantLoads).toHaveLength(2);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-2"
        view="directory"
      />,
    );
  });
  expect(userLoads).toEqual(["user-a"]);

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-3"
        view="directory"
      />,
    );
  });
  expect(userLoads).toEqual(["user-a", "user-a"]);
});

test("cursor updates on directory refresh selected user quietly and skip when no user is selected", () => {
  const userCalls: Array<{
    options: GroupDetailsRefreshOptions | undefined;
    userId: string | null;
  }> = [];
  const stableProps = {
    refreshGrants: async () => {},
    refreshSelectedGroupDetails: async () => {},
    refreshSelectedUserDetail: async (
      userId: string | null,
      options?: GroupDetailsRefreshOptions,
    ) => {
      userCalls.push({ options, userId });
    },
    selectedGroupAvailable: false,
    selectedGroupId: null,
    selectedGroupStateHash: null,
    skippedGroupDetailsEffectRef: { current: null },
    view: "directory" as const,
  };

  const view = render(
    <DetailRefreshProbe
      {...stableProps}
      readModelCursor="cursor-1"
      selectedUserId="user-a"
    />,
  );
  expect(userCalls).toEqual([{ options: undefined, userId: "user-a" }]);

  // Cursor-only sync update runs quietly without flipping loadingUserDetail.
  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-2"
        selectedUserId="user-a"
      />,
    );
  });
  expect(userCalls).toEqual([
    { options: undefined, userId: "user-a" },
    {
      options: { clearError: true, manageLoading: false },
      userId: "user-a",
    },
  ]);

  // Deselecting clears once; subsequent cursor updates with null user do not re-run.
  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-2"
        selectedUserId={null}
      />,
    );
  });
  expect(userCalls).toHaveLength(3);
  expect(userCalls[2]).toEqual({ options: undefined, userId: null });

  act(() => {
    view.rerender(
      <DetailRefreshProbe
        {...stableProps}
        readModelCursor="cursor-3"
        selectedUserId={null}
      />,
    );
  });
  expect(userCalls).toHaveLength(3);
});

test("an open member shows a leave request that was checked after the directory was read", () => {
  const quiet: boolean[] = [];
  const stableProps = {
    readModelCursor: "cursor-1",
    refreshGrants: async () => {},
    refreshSelectedGroupDetails: async () => {},
    refreshSelectedUserDetail: async (
      _userId: string | null,
      options?: GroupDetailsRefreshOptions,
    ) => {
      quiet.push(options?.manageLoading === false);
    },
    selectedGroupAvailable: false,
    selectedGroupId: null,
    selectedGroupStateHash: null,
    selectedUserId: "user-a",
    skippedGroupDetailsEffectRef: { current: null },
    view: "directory" as const,
  };
  const directory = (requestedAt: string | null): LeaveRequestDirectory => ({
    users: [
      { leaveRequest: requestedAt ? { requestedAt } : null, userId: "user-a" },
    ],
  });
  const view = render(
    <DetailRefreshProbe {...stableProps} directory={directory(null)} />,
  );
  const show = (next: LeaveRequestDirectory) =>
    act(() => {
      view.rerender(<DetailRefreshProbe {...stableProps} directory={next} />);
    });

  show(directory(null));
  expect(quiet).toEqual([false]);
  show(directory("2026-12-19T00:00:00.000Z"));
  expect(quiet).toEqual([false, true]);
});

test("StrictMode double-effect mount keeps the initial directory load foreground", () => {
  const optionsSeen: Array<GroupDetailsRefreshOptions | undefined> = [];
  render(
    <StrictMode>
      <DetailRefreshProbe
        directory={{ users: [{ leaveRequest: null, userId: "user-a" }] }}
        readModelCursor="cursor-1"
        refreshGrants={async () => {}}
        refreshSelectedGroupDetails={async () => {}}
        refreshSelectedUserDetail={async (_userId, options) => {
          optionsSeen.push(options);
        }}
        selectedGroupAvailable={false}
        selectedGroupId={null}
        selectedGroupStateHash={null}
        selectedUserId="user-a"
        skippedGroupDetailsEffectRef={{ current: null }}
        view="directory"
      />
    </StrictMode>,
  );

  expect(optionsSeen).toEqual([undefined, undefined]);
});
