import { expect, test } from "bun:test";
import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import {
  projectEngineContainerGrants,
  projectEngineDirectoryAndGroups,
  projectEngineGroupContainers,
} from "./engineOrgReadModelAdapter";

const STORED_GRANT = {
  createdAt: "2026-04-05T00:00:00.000Z",
  metadataAccessEpoch: 7,
  metadataAccessStateHash: "access-hash",
  metadataDocumentId: "folder-metadata",
  updatedAt: "2026-04-06T00:00:00.000Z",
};

const readModel: EngineOrgReadModelResult = {
  appliedCursor: "cursor-1",
  dataUsage: null,
  directoryUsers: [
    {
      createdAt: "2026-04-01T00:00:00.000Z",
      disabledAt: null,
      disabledByUserId: null,
      encapsulationKeyFingerprint: "encapsulation-key",
      isPersonalOrganizationOwner: false,
      joinedAt: "2026-04-02T00:00:00.000Z",
      leaveRequest: null,
      profileDocumentId: null,
      signingKeyFingerprint: "signing-key",
      sortOrder: 0,
      status: "disabled",
      twoFactorRequired: false,
      updatedAt: "2026-04-03T00:00:00.000Z",
      userId: "user-1",
    },
  ],
  grants: [
    {
      ...STORED_GRANT,
      accessLevel: "write",
      containerId: "folder",
      depth: 0,
      isBuiltin: false,
      parentId: null,
      signingKeyFingerprint: null,
      subjectId: "engineers",
      subjectType: "group",
    },
  ],
  groupMembers: [],
  groups: [
    {
      createdAt: "2026-04-04T00:00:00.000Z",
      groupId: "engineers",
      isBuiltin: false,
      keyEpoch: null,
      keyFingerprint: null,
      memberCount: null,
      membersStateHash: null,
      name: "Engineers",
      nameUnreadable: false,
      sortOrder: 0,
      stateHash: null,
      stateVersion: null,
    },
  ],
  organizationId: "org-1",
  paused: false,
  state: {
    cursor: "cursor-1",
    memberGroupId: "members",
    memberGroupStateHash: null,
    organizationId: "org-1",
    organizationKeyEpoch: null,
    organizationKeyFingerprint: null,
    organizationMemberCount: null,
    organizationStateHash: null,
    organizationStateVersion: null,
    profileDocumentId: null,
    updatedAt: "2026-04-09T00:00:00.000Z",
  },
};

test("members and groups show the times that are stored for them", () => {
  const projected = projectEngineDirectoryAndGroups(readModel, "user-1");
  expect(projected?.groups[0]?.createdAt).toBe("2026-04-04T00:00:00.000Z");
  expect(projected?.directory.users[0]).toMatchObject({
    createdAt: "2026-04-01T00:00:00.000Z",
    // The time of the change is not stored, and no other time stands in for it.
    disabledAt: null,
    joinedAt: "2026-04-02T00:00:00.000Z",
    status: "disabled",
  });
});

test("a member whose day of joining is missing gets no other day", () => {
  const directoryUsers = readModel.directoryUsers.map((user) => ({
    ...user,
    joinedAt: null,
  }));
  const projected = projectEngineDirectoryAndGroups(
    { ...readModel, directoryUsers },
    "user-1",
  );
  expect(projected?.directory.users[0]?.joinedAt).toBe("");
});

test("who runs the organization is told by Admins, and by who owns it", () => {
  const [member] = readModel.directoryUsers;
  const [custom] = readModel.groups;
  if (!member || !custom) throw new Error("incomplete fixture");
  const model: EngineOrgReadModelResult = {
    ...readModel,
    directoryUsers: [
      { ...member, isPersonalOrganizationOwner: true, userId: "owner" },
      { ...member, sortOrder: 1, userId: "admin" },
      { ...member, sortOrder: 2, userId: "member" },
    ],
    groupMembers: [
      { groupId: "admins", userId: "admin" },
      { groupId: "engineers", userId: "member" },
    ].map((at, sortOrder) => ({
      ...at,
      role: "member",
      sortOrder,
      stateHash: "state",
    })),
    groups: [
      ...readModel.groups,
      { ...custom, groupId: "admins", isBuiltin: true, name: "Admins" },
    ],
  };
  const seenBy = (userId: string) =>
    projectEngineDirectoryAndGroups(model, userId)?.directory;
  expect(
    seenBy("member")?.users.map((user) => user.isPersonalOrganizationOwner),
  ).toEqual([true, false, false]);
  const runsIt = ["owner", "admin", "member"].map(
    (userId) => seenBy(userId)?.currentUser.isOrgAdmin,
  );
  expect(runsIt).toEqual([true, true, false]);
});

test("a grant shows its own times and the key state of its folder", () => {
  const names = new Map([["folder", "Plans"]]);
  expect(projectEngineContainerGrants(readModel, names)?.grants).toMatchObject([
    { ...STORED_GRANT, containerDisplayName: "Plans" },
  ]);
  expect(
    projectEngineGroupContainers(readModel, "engineers", names)?.containers,
  ).toMatchObject([STORED_GRANT]);
});
