import { afterEach, expect, mock, test } from "bun:test";
import type { OrganizationGroupMutationResult } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useOrgManagerDisableRosterUser } from "./useOrgManagerDisableRosterUser";

type Params = Parameters<typeof useOrgManagerDisableRosterUser>[0];

afterEach(() => {
  cleanup();
});

/** What the engine hands back after Bob left `groupId`. */
const withoutBobIn = (groupId: string) =>
  ({
    directoryAndGroups: { memberGroupId: groupId },
    receipt: null,
  }) as unknown as OrganizationGroupMutationResult;

/** Alice disables Bob, who is in Admins and in Members, but not in Team. */
async function disableBob(
  removeUserFromGroup: (
    groupId: string,
    userId: string,
    name: string,
  ) => Promise<OrganizationGroupMutationResult>,
) {
  const removed = mock(removeUserFromGroup);
  const setError = mock((_error: unknown) => {});
  const refreshDirectoryAndGroups = mock(async (_options: unknown) => ({
    didLoad: false as const,
    groupId: null,
  }));
  const refreshSelectedUserDetail = mock(async (_userId: unknown) => {});
  const directory = {
    currentUser: { isOrgAdmin: true },
    organizationId: "org-a",
    profileDocumentId: null,
    users: [{ isSelf: false, status: "active", userId: "bob" }],
  };
  const groups = [
    { groupId: "members", isBuiltin: true, name: "Members" },
    { groupId: "admins", isBuiltin: true, name: "Admins" },
    { groupId: "team", isBuiltin: false, name: "Team" },
  ];
  const view = renderHook(() =>
    useOrgManagerDisableRosterUser({
      appData: { auth: { organizationId: "org-a", userId: "alice" } },
      canDisableRosterUsers: true,
      directory,
      groups,
      invalidateSelectedGroupDetails: () => {},
      isOperationActive: () => true,
      logError: () => {},
      memberGroupId: "members",
      orgManagerActions: {
        loadDirectoryAndGroups: async () => ({
          directory,
          groups,
          memberGroupId: "members",
        }),
        loadGroupMembers: async (groupId: string) => ({
          groupId,
          members: groupId === "team" ? [] : [{ userId: "bob" }],
        }),
        removeUserFromGroup: removed,
      },
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails: async () => {},
      refreshSelectedUserDetail,
      selectedUserIdRef: { current: "bob" },
      setError,
      setMutating: () => {},
    } as unknown as Params),
  );
  await act(() => view.result.current("bob"));
  return {
    refreshed: refreshDirectoryAndGroups.mock.calls.map(([options]) => options),
    refreshSelectedUserDetail,
    removed: removed.mock.calls,
    setError,
  };
}

test("disabling somebody takes them out of each of their groups, and out of Members last", async () => {
  const done = await disableBob(async (groupId) => withoutBobIn(groupId));
  expect(done.removed).toEqual([
    ["admins", "bob", "Admins"],
    ["members", "bob", "Members"],
  ]);
  // The answer to the last change covers the earlier ones, so nothing is read again.
  expect(done.refreshed).toEqual([
    {
      afterMutation: true,
      mutationResult: withoutBobIn("members"),
      skipNextGroupDetailsEffect: true,
    },
  ]);
  expect(done.refreshSelectedUserDetail).toHaveBeenCalledWith("bob");
  expect(done.setError).toHaveBeenLastCalledWith(null);
});

test("somebody who could not be taken out of Members is shown without the groups that they left", async () => {
  const done = await disableBob(async (groupId) => {
    if (groupId === "members") throw new Error("The server refused");
    return withoutBobIn(groupId);
  });
  expect(done.removed).toHaveLength(2);
  expect(done.refreshed).toEqual([
    {
      afterMutation: true,
      mutationResult: withoutBobIn("admins"),
      skipNextGroupDetailsEffect: true,
    },
  ]);
  expect(done.setError).toHaveBeenLastCalledWith("The server refused");
});
