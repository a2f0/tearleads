import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type ResolvedUserIdentity,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as identityLinks from "../../../providers/identity-links/useIdentityLinks";
import { ORG_MANAGER_LABELS } from "../labels";
import { useOrgManagerMembershipMutations } from "./useOrgManagerMembershipMutations";

type Params = Parameters<typeof useOrgManagerMembershipMutations>[0];
type DirectoryUser = NonNullable<Params["directory"]>["users"][number];

afterEach(() => {
  cleanup();
  mock.restore();
});

/** What the engine hands back after a change. */
const CHANGED = { directoryAndGroups: null, receipt: null };

/** Alice, who owns the organization, has the group "Team" open and Bob selected. */
function openTeam(
  actions: Readonly<Record<string, unknown>>,
  shown: Partial<Params> = {},
) {
  const resolveVerified = mock(async () => null);
  const verifyLink = mock(async (): Promise<ResolvedUserIdentity> => {
    throw new Error("A directory selection is not an identity link");
  });
  spyOn(identityLinks, "useIdentityLinks").mockReturnValue({
    createLink: async () => "unused",
    createLinkFor: async () => null,
    linkFromToken: (token) => token,
    resolveVerified,
    verifyLink,
  });
  const setError = mock((_error: unknown) => {});
  const setAddUserId = mock((_userId: unknown) => {});
  const refreshDirectoryAndGroups = mock(async (_options: unknown) => ({
    didLoad: false as const,
    groupId: null,
  }));
  const view = renderHook(() =>
    useOrgManagerMembershipMutations({
      addUserId: "bob",
      appData: {
        auth: { organizationId: "org-a", userId: "alice" },
      } as unknown as Params["appData"],
      directory: {
        currentUser: { isOrgAdmin: true },
        organizationId: "org-a",
        profileDocumentId: null,
        users: [
          {
            isPersonalOrganizationOwner: true,
            status: "active",
            userId: "alice",
          } as DirectoryUser,
          { status: "active", userId: "bob" } as DirectoryUser,
        ],
      },
      invalidateSelectedGroupDetails: () => {},
      isOperationActive: () => true,
      keyCapabilities: { canDecrypt: true, canSign: true },
      logError: () => {},
      memberGroupId: "members",
      members: { groupId: "team", organizationId: "org-a", members: [] },
      orgManagerActions: actions as unknown as Params["orgManagerActions"],
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails: async () => {},
      selectedGroupId: "team",
      selectedGroupName: "Team",
      selectedGroupIsAdminsGroup: false,
      selectedGroupIsMembersGroup: false,
      setAddUserId,
      setError,
      setMutating: () => {},
      ...shown,
    }),
  );
  return {
    addUser: () => act(() => view.result.current.addUser()),
    refreshDirectoryAndGroups,
    removeMember: (userId: string) =>
      act(() => view.result.current.removeMember(userId)),
    resolveVerified,
    setAddUserId,
    setError,
    verifyLink,
  };
}

test("an active directory selection reaches SDK admission and displays its refusal without clearing the selection", async () => {
  const refusal = new UnverifiedUserIdentityError("bob");
  const addUserToGroup = mock(async () => {
    throw refusal;
  });
  const team = openTeam({ addUserToGroup });
  await team.addUser();
  expect(addUserToGroup).toHaveBeenCalledWith("team", "bob", "Team");
  expect(team.resolveVerified).not.toHaveBeenCalled();
  expect(team.verifyLink).not.toHaveBeenCalled();
  expect(team.setError).toHaveBeenLastCalledWith(refusal.message);
  expect(team.setAddUserId).not.toHaveBeenCalled();
  expect(team.refreshDirectoryAndGroups).not.toHaveBeenCalled();
});

test("the lists show what the engine hands back after a member joins or leaves", async () => {
  const addUserToGroup = mock(async () => CHANGED);
  const removeUserFromGroup = mock(async () => CHANGED);
  const team = openTeam({ addUserToGroup, removeUserFromGroup });

  await team.addUser();
  expect(team.setAddUserId).toHaveBeenCalledWith("");
  await team.removeMember("bob");
  expect(removeUserFromGroup).toHaveBeenCalledWith("team", "bob", "Team");

  // Applied as it is, without asking the server again.
  const applied = {
    afterMutation: true,
    mutationResult: CHANGED,
    skipNextGroupDetailsEffect: true,
  };
  expect(team.refreshDirectoryAndGroups.mock.calls).toEqual([
    [applied],
    [applied],
  ]);
  expect(team.setError).toHaveBeenLastCalledWith(null);
});

test("the owner of a personal organization stays in Admins and Members", async () => {
  const removeUserFromGroup = mock(async () => CHANGED);
  for (const shown of [
    { selectedGroupId: "admins", selectedGroupIsAdminsGroup: true },
    { selectedGroupId: "members", selectedGroupIsMembersGroup: true },
  ]) {
    const group = openTeam({ removeUserFromGroup }, shown);
    await group.removeMember("alice");
    expect(group.setError).toHaveBeenLastCalledWith(
      ORG_MANAGER_LABELS.personalOrganizationOwnerProtection,
    );
    cleanup();
  }
  expect(removeUserFromGroup).not.toHaveBeenCalled();

  // Any other group lets them go.
  await openTeam({ removeUserFromGroup }).removeMember("alice");
  expect(removeUserFromGroup).toHaveBeenCalledWith("team", "alice", "Team");
});

test("nobody joins or leaves a group whose name cannot be read", async () => {
  const addUserToGroup = mock(async () => CHANGED);
  const removeUserFromGroup = mock(async () => CHANGED);
  const group = openTeam(
    { addUserToGroup, removeUserFromGroup },
    { selectedGroupName: null },
  );
  await group.addUser();
  await group.removeMember("bob");
  expect(group.setError.mock.calls).toEqual([
    [ORG_MANAGER_LABELS.groupNameUnavailable],
    [ORG_MANAGER_LABELS.groupNameUnavailable],
  ]);
  expect(addUserToGroup).not.toHaveBeenCalled();
  expect(removeUserFromGroup).not.toHaveBeenCalled();
});

test("a disabled user joins no group but Members, picked or by their link", async () => {
  const addUserToGroup = mock(async () => CHANGED);
  const directory = {
    currentUser: { isOrgAdmin: true },
    organizationId: "org-a",
    profileDocumentId: null,
    users: [{ status: "disabled", userId: "bob" } as DirectoryUser],
  };
  for (const addUserId of ["bob", "link-to-bob"]) {
    const team = openTeam({ addUserToGroup }, { addUserId, directory });
    team.verifyLink.mockResolvedValue({
      userId: "bob",
    } as ResolvedUserIdentity);
    await team.addUser();
    expect(team.setError).toHaveBeenLastCalledWith(
      ORG_MANAGER_LABELS.userNotFound,
    );
    cleanup();
  }
  expect(addUserToGroup).not.toHaveBeenCalled();

  const members = openTeam(
    { addUserToGroup },
    {
      addUserId: "link-to-bob",
      directory,
      selectedGroupIsMembersGroup: true,
    },
  );
  members.verifyLink.mockResolvedValue({
    userId: "bob",
  } as ResolvedUserIdentity);
  await members.addUser();
  expect(addUserToGroup).toHaveBeenCalledWith("team", "bob", "Team");
});

test("a removal that outlives its organization leaves the lists alone", async () => {
  let active = true;
  const team = openTeam(
    {
      removeUserFromGroup: async () => {
        active = false;
        return CHANGED;
      },
    },
    { isOperationActive: () => active },
  );
  await team.removeMember("bob");
  expect(active).toBe(false);
  expect(team.refreshDirectoryAndGroups).not.toHaveBeenCalled();
});
