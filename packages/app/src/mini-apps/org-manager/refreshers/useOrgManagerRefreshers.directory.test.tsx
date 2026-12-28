import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { ORG_MANAGER_LABELS } from "../labels";
import type {
  DirectoryRefreshOptions,
  DirectoryRefreshResult,
} from "../refresh";
import { useOrgManagerRefreshers } from "./useOrgManagerRefreshers";

afterEach(() => cleanup());

const ORGANIZATION_ID = "00000000-0000-4000-8000-00000000000a";

const localDirectoryState = {
  directory: {
    organizationId: ORGANIZATION_ID,
    currentUser: { isOrgAdmin: true },
    profileDocumentId: null,
    users: [],
  },
  groups: [],
  memberGroupId: "group-members",
  readModelCursor: "cursor-1",
};

const directoryStateWithGroups = {
  ...localDirectoryState,
  groups: ["group-a", "group-b"].map((groupId) => ({
    currentState: { stateHash: `state of ${groupId}` },
    groupId,
  })),
};

function createRefresherHarness(input: {
  readonly loadDirectoryAndGroups: () => Promise<unknown>;
  readonly loadGroupDetails?: (groupId: string) => Promise<void>;
  readonly loadLocalDirectoryAndGroups: () => Promise<unknown>;
  readonly openGroupId?: string;
  readonly openUserId?: string;
}) {
  const detailReads: string[] = [];
  const userReads: string[] = [];
  const selectedUserIdRef = { current: input.openUserId ?? null };
  const shownMembers: unknown[] = [];
  const selectedGroupIdRef = { current: input.openGroupId ?? null };
  const directoryValues: unknown[] = [];
  const errors: Array<string | null> = [];
  const settledValues: boolean[] = [];
  const noop = () => undefined;
  const params = {
    appData: {
      auth: {
        isAuthenticated: true,
        organizationId: ORGANIZATION_ID,
        userId: "00000000-0000-4000-8000-00000000001a",
      },
    },
    beginRequest: createOrgManagerRequestGuard(),
    canLoadAuthenticatedOrgData: true,
    clearRosterProfileEditRequest: noop,
    closeOrganizationDetails: noop,
    dataUsageRef: { current: null },
    orgManagerActions: {
      loadDirectoryAndGroups: input.loadDirectoryAndGroups,
      loadDirectoryAndGroupsAfterMutation: input.loadDirectoryAndGroups,
      loadGrants: async () => ({ grants: [], organizationId: ORGANIZATION_ID }),
      loadGroupPresentationDetails: async (groupId: string) => {
        detailReads.push(groupId);
        await input.loadGroupDetails?.(groupId);
        return { members: `members of ${groupId}`, policyHistory: null };
      },
      loadLocalDirectoryAndGroups: input.loadLocalDirectoryAndGroups,
      loadUserDetail: async (userId: string) => {
        userReads.push(userId);
        return null;
      },
    },
    selectGroup: noop,
    selectUser: (userId: string | null) => {
      selectedUserIdRef.current = userId;
    },
    selectedGroupIdRef,
    selectedGroupStateHashRef: { current: null },
    selectedUserIdRef,
    skippedGroupDetailsEffectRef: { current: null },
    setDataUsage: noop,
    setDirectory: (value: unknown) => {
      directoryValues.push(value);
    },
    setError: (value: string | null) => {
      errors.push(value);
    },
    setGrants: noop,
    setGroupPolicyHistory: noop,
    setGroups: noop,
    markDataUsageSettled: noop,
    markDirectorySettled: () => {
      settledValues.push(true);
    },
    markGrantsSettled: noop,
    markGroupDetailsSettled: noop,
    markOrganizationPolicyHistorySettled: noop,
    setLoading: noop,
    setLoadingUserDetail: noop,
    setMemberGroupId: noop,
    setMembers: (value: unknown) => {
      shownMembers.push(value);
    },
    setOrganizationPolicyHistory: noop,
    setReadModelCursor: noop,
    sendDialogEvent: noop,
    setUserDetail: noop,
    view: input.openGroupId ? "groups" : "directory",
  } as unknown as Parameters<typeof useOrgManagerRefreshers>[0];
  const view = renderHook(() => useOrgManagerRefreshers(params));
  return {
    detailReads,
    directoryValues,
    errors,
    openGroup: (groupId: string) => {
      selectedGroupIdRef.current = groupId;
      return view.result.current.refreshSelectedGroupDetails(groupId);
    },
    refreshOrgManager: () => view.result.current.refreshOrgManager(),
    settledValues,
    shownMembers,
    userReads,
    refreshDirectoryAndGroups: (
      options?: DirectoryRefreshOptions,
    ): Promise<DirectoryRefreshResult> =>
      view.result.current.refreshDirectoryAndGroups(options),
  };
}

test("a transient null reconcile keeps the painted local projection", async () => {
  const harness = createRefresherHarness({
    // The SDK declines without I/O when offline or the database is not ready.
    loadDirectoryAndGroups: async () => undefined,
    loadLocalDirectoryAndGroups: async () => localDirectoryState,
  });

  const result = await harness.refreshDirectoryAndGroups();

  expect(result.didLoad).toBe(true);
  expect(harness.directoryValues).toEqual([
    localDirectoryState.directory,
    localDirectoryState.directory,
  ]);
  expect(harness.errors).not.toContain(
    ORG_MANAGER_LABELS.failedLoadDirectoryGroups,
  );
});

test("an authoritative purge during reconcile resets the directory state", async () => {
  let localLoads = 0;
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => null,
    // The first local load paints last-known-good; the reread after the null
    // reconcile finds the projection purged by the authoritative denial.
    loadLocalDirectoryAndGroups: async () => {
      localLoads += 1;
      return localLoads === 1 ? localDirectoryState : null;
    },
  });

  const result = await harness.refreshDirectoryAndGroups();

  expect(result.didLoad).toBe(false);
  expect(harness.directoryValues).toEqual([
    localDirectoryState.directory,
    null,
  ]);
  expect(harness.errors).toContain(
    ORG_MANAGER_LABELS.failedLoadDirectoryGroups,
  );
});

test("a missing local projection on a local-only pass is not an error", async () => {
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => {
      throw new Error("local-only pass must not reconcile");
    },
    loadLocalDirectoryAndGroups: async () => null,
  });

  const result = await harness.refreshDirectoryAndGroups({ localOnly: true });

  expect(result.didLoad).toBe(false);
  expect(harness.directoryValues).toEqual([null]);
  expect(harness.errors).not.toContain(
    ORG_MANAGER_LABELS.failedLoadDirectoryGroups,
  );
});

test("a completed pass marks the scope settled even when it found nothing", async () => {
  // "Settled" is what lets the views distinguish an empty organization from one
  // that has not been fetched yet, so a pass that produces no directory must
  // still record that it looked.
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => undefined,
    loadLocalDirectoryAndGroups: async () => undefined,
  });

  await harness.refreshDirectoryAndGroups();

  expect(harness.settledValues).toEqual([true]);
});

test("a pass that does not manage the loading flag still settles the scope", async () => {
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => localDirectoryState,
    loadLocalDirectoryAndGroups: async () => localDirectoryState,
  });

  await harness.refreshDirectoryAndGroups({ manageLoading: false });

  expect(harness.settledValues).toEqual([true]);
});

test("a refresh that a background read overtakes keeps the open group", async () => {
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => directoryStateWithGroups,
    loadLocalDirectoryAndGroups: async () => directoryStateWithGroups,
    openGroupId: "group-a",
  });

  const refresh = harness.refreshOrgManager();
  await harness.refreshDirectoryAndGroups({ localOnly: true });
  await refresh;

  expect(harness.shownMembers).toEqual(["members of group-a"]);
});

test("a refresh that finds the open user gone does not read it again", async () => {
  const directoryState = {
    ...localDirectoryState,
    directory: { ...localDirectoryState.directory, users: [{ userId: "ada" }] },
  };
  const refreshWithOpenUser = async (openUserId: string) => {
    const harness = createRefresherHarness({
      loadDirectoryAndGroups: async () => directoryState,
      loadLocalDirectoryAndGroups: async () => directoryState,
      openUserId,
    });
    await harness.refreshOrgManager();
    return harness;
  };

  expect((await refreshWithOpenUser("ada")).userReads).toEqual(["ada"]);
  const gone = await refreshWithOpenUser("grace");
  expect(gone.userReads).toEqual([]);
  expect(gone.errors.filter(Boolean)).toEqual([]);
});

test("a late refresh does not replace a group that was opened after it", async () => {
  const slowGroup = Promise.withResolvers<void>();
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => directoryStateWithGroups,
    loadGroupDetails: async (groupId) => {
      if (groupId === "group-a") await slowGroup.promise;
    },
    loadLocalDirectoryAndGroups: async () => directoryStateWithGroups,
    openGroupId: "group-a",
  });

  const refresh = harness.refreshOrgManager();
  await waitFor(() => expect(harness.detailReads).toEqual(["group-a"]));
  await harness.openGroup("group-b");
  slowGroup.resolve();
  await refresh;

  expect(harness.shownMembers).toEqual(["members of group-b"]);
});

test("a refresh that a newer one replaced does not read the group again", async () => {
  const slowDirectory = Promise.withResolvers<void>();
  let remoteReads = 0;
  const harness = createRefresherHarness({
    loadDirectoryAndGroups: async () => {
      remoteReads += 1;
      if (remoteReads === 1) await slowDirectory.promise;
      return directoryStateWithGroups;
    },
    loadLocalDirectoryAndGroups: async () => directoryStateWithGroups,
    openGroupId: "group-a",
  });

  const older = harness.refreshOrgManager();
  await waitFor(() => expect(remoteReads).toBe(1));
  await harness.refreshOrgManager();
  slowDirectory.resolve();
  await older;

  expect(harness.detailReads).toEqual(["group-a"]);
});
