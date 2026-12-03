import { expect, mock, test } from "bun:test";
import type {
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { ORG_MANAGER_LABELS } from "../labels";
import { loadRosterDisableMembershipTargets } from "./rosterDisableMembershipTargets";

function group(groupId: string): OrganizationGroupSummary {
  return {
    groupId,
    name: groupId,
    nameUnreadable: false,
    organizationId: "org",
    createdAt: "2026-09-27T00:00:00.000Z",
    currentState: null,
    isBuiltin: groupId === "Admins",
  };
}

function reconciled(
  groups: ReadonlyArray<OrganizationGroupSummary>,
  memberGroupId = "Members",
): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId: "org",
      profileDocumentId: null,
      users: [],
    },
    groups: [...groups],
    memberGroupId,
    readModelCursor: "cursor-1",
  };
}

function fixture(initialGroups?: ReadonlyArray<OrganizationGroupSummary>) {
  const groups = initialGroups ?? [
    group("Members"),
    group("Admins"),
    group("Ordinary"),
    group("Unrelated"),
  ];
  return {
    disabledUserId: "removed-user",
    groups,
    memberGroupId: "Members",
    organizationId: "org",
    isOperationActive: () => true,
    setError: mock((_message: string) => {}),
    orgManagerActions: {
      loadDirectoryAndGroups: mock(async () => reconciled(groups)),
      loadGroupMembers: mock(
        async (
          groupId: string,
          _options?: { readonly reconcile?: boolean | undefined },
        ) => ({
          groupId,
          organizationId: "org",
          members:
            groupId === "Unrelated"
              ? []
              : [
                  {
                    userId: "removed-user",
                    role: "member" as const,
                    encapsulationKeyFingerprint: null,
                    encapsulationPublicKey: null,
                    signingKeyFingerprint: null,
                    signingPublicKey: null,
                  },
                ],
        }),
      ),
    },
  };
}

test("disable reconciles once and removes ordinary memberships and Admins before Members", async () => {
  const input = fixture();
  expect(await loadRosterDisableMembershipTargets(input)).toEqual([
    { groupId: "Admins", name: "Admins" },
    { groupId: "Ordinary", name: "Ordinary" },
    { groupId: "Members", name: "Members" },
  ]);
  expect(input.orgManagerActions.loadDirectoryAndGroups).toHaveBeenCalledTimes(
    1,
  );
  expect(input.orgManagerActions.loadGroupMembers).toHaveBeenCalledTimes(4);
  for (const call of input.orgManagerActions.loadGroupMembers.mock.calls) {
    expect(call[1]).toEqual({ reconcile: false });
  }
  expect(input.setError).not.toHaveBeenCalled();
});

test("disable discovers memberships added remotely after initial render", async () => {
  const staleGroups = [group("Members"), group("Admins")];
  const input = fixture(staleGroups);
  const remoteGroup = group("RemoteGroup");
  const remoteGroups = [...staleGroups, remoteGroup];
  let reconciledYet = false;
  const targets = await loadRosterDisableMembershipTargets({
    ...input,
    orgManagerActions: {
      loadDirectoryAndGroups: mock(async () => {
        reconciledYet = true;
        return reconciled(remoteGroups);
      }),
      loadGroupMembers: mock(async (groupId: string) => ({
        groupId,
        organizationId: "org",
        members:
          groupId === "Members" || (reconciledYet && groupId === "RemoteGroup")
            ? [
                {
                  userId: "removed-user",
                  role: "member" as const,
                  encapsulationKeyFingerprint: null,
                  encapsulationPublicKey: null,
                  signingKeyFingerprint: null,
                  signingPublicKey: null,
                },
              ]
            : [],
      })),
    },
  });
  expect(targets).toEqual([
    { groupId: "RemoteGroup", name: "RemoteGroup" },
    { groupId: "Members", name: "Members" },
  ]);
  expect(input.setError).not.toHaveBeenCalled();
});

test("failed organization reconcile prevents roster removal", async () => {
  for (const failure of [undefined, null] as const) {
    const input = fixture();
    const result = await loadRosterDisableMembershipTargets({
      ...input,
      orgManagerActions: {
        ...input.orgManagerActions,
        loadDirectoryAndGroups: mock(async () => failure),
      },
    });
    expect(result).toBeNull();
    expect(input.orgManagerActions.loadGroupMembers).not.toHaveBeenCalled();
    expect(input.setError).toHaveBeenCalledWith(
      ORG_MANAGER_LABELS.failedLoadGroupMembers,
    );
  }
});

test("failed ordinary membership lookup prevents roster removal", async () => {
  const input = fixture();
  const result = await loadRosterDisableMembershipTargets({
    ...input,
    orgManagerActions: {
      ...input.orgManagerActions,
      loadGroupMembers: async (groupId, options) =>
        groupId === "Ordinary"
          ? null
          : input.orgManagerActions.loadGroupMembers(groupId, options),
    },
  });
  expect(result).toBeNull();
  expect(input.setError).toHaveBeenCalledWith(
    ORG_MANAGER_LABELS.failedLoadGroupMembers,
  );
});

test("changing organizations during lookup prevents roster removal", async () => {
  const input = fixture();
  expect(
    await loadRosterDisableMembershipTargets({
      ...input,
      isOperationActive: () => false,
    }),
  ).toBeNull();
  expect(input.setError).not.toHaveBeenCalled();
});

test("a membership in a group without a readable name refuses the disable", async () => {
  for (const unnamed of [
    { name: "", nameUnreadable: true },
    { name: "", nameUnreadable: false },
  ]) {
    const input = fixture();
    const groupsWithUnnamed = input.groups.map((item) =>
      item.groupId === "Ordinary" ? { ...item, ...unnamed } : item,
    );
    const setError = mock((_error: string) => undefined);
    const result = await loadRosterDisableMembershipTargets({
      ...input,
      groups: groupsWithUnnamed,
      orgManagerActions: {
        ...input.orgManagerActions,
        loadDirectoryAndGroups: mock(async () => reconciled(groupsWithUnnamed)),
      },
      setError,
    });
    expect(result).toBeNull();
    expect(setError).toHaveBeenCalledWith(
      ORG_MANAGER_LABELS.groupNameUnavailable,
    );
  }
});
