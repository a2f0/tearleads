import { expect, test } from "bun:test";
import type {
  OrganizationContainerGrant,
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { formatRevokeGrantError } from "./revokeGrantErrorMessage";

function makeGrant(
  overrides: Partial<OrganizationContainerGrant> = {},
): OrganizationContainerGrant {
  return {
    accessLevel: "write",
    containerDisplayName: "Roadmap",
    containerId: "container-1",
    createdAt: "2026-05-20T12:00:00.000Z",
    depth: 0,
    groupId: null,
    groupName: null,
    isBuiltin: false,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "access-state-hash",
    metadataDocumentId: null,
    parentId: null,
    signingKeyFingerprint: null,
    subjectId: "user-bob",
    subjectType: "user",
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: "user-bob",
    ...overrides,
  };
}

function makeGroup(
  overrides: Partial<OrganizationGroupSummary> = {},
): OrganizationGroupSummary {
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    currentState: null,
    groupId: "group-1",
    isBuiltin: false,
    name: "Editors",
    nameUnreadable: false,
    organizationId: "org-1",
    ...overrides,
  };
}

function makeDirectoryUser(
  overrides: Partial<OrganizationDirectoryUser> = {},
): OrganizationDirectoryUser {
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    disabledAt: null,
    disabledByUserId: null,
    encapsulationKeyFingerprint: "enc",
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-05-20T12:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: null,
    signingKeyFingerprint: "sig",
    status: "active",
    twoFactorRequired: false,
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: "user-bob",
    ...overrides,
  };
}

test("names the user when revoking a user grant fails", () => {
  expect(
    formatRevokeGrantError(makeGrant(), {
      profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]),
    }),
  ).toBe("Bob still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(makeGrant({ userId: null, subjectId: "user-bob" }), {
      profileDisplayNamesByUserId: new Map([["user-bob", "  Bob  "]]),
    }),
  ).toBe("Bob still has access to this folder. Try again.");
});

test("falls back cleanly when a user grant has no display name", () => {
  expect(formatRevokeGrantError(makeGrant())).toBe(
    "This person still has access to this folder. Try again.",
  );
  expect(
    formatRevokeGrantError(makeGrant(), {
      profileDisplayNamesByUserId: new Map([["user-bob", "   "]]),
    }),
  ).toBe("This person still has access to this folder. Try again.");
});

test("uses grammatically correct copy for self grants without a profile name", () => {
  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: "user-self" }),
      { currentUserId: "user-self" },
    ),
  ).toBe("You still have access to this folder. Try again.");

  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: null }),
      {
        directory: {
          users: [makeDirectoryUser({ isSelf: true, userId: "user-self" })],
        },
      },
    ),
  ).toBe("You still have access to this folder. Try again.");

  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: "user-self" }),
      {
        currentUserId: "user-self",
        profileDisplayNamesByUserId: new Map([["user-self", "Alice"]]),
      },
    ),
  ).toBe("Alice still has access to this folder. Try again.");
});

test("names the group or falls back when revoking a group grant fails", () => {
  const groupGrant = makeGrant({
    groupId: "group-1",
    groupName: "Editors",
    subjectId: "group-1",
    subjectType: "group",
    userId: null,
  });

  expect(formatRevokeGrantError(groupGrant)).toBe(
    "Editors still has access to this folder. Try again.",
  );

  expect(
    formatRevokeGrantError(
      { ...groupGrant, groupId: null, groupName: "" },
      { groups: [makeGroup({ groupId: "group-1", name: "Design" })] },
    ),
  ).toBe("Design still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(groupGrant, {
      groups: [makeGroup({ groupId: "group-1", name: "Core Editors" })],
    }),
  ).toBe("Core Editors still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(groupGrant, {
      groups: [
        makeGroup({
          groupId: "group-1",
          name: "",
          nameUnreadable: true,
        }),
      ],
    }),
  ).toBe("This group still has access to this folder. Try again.");

  expect(formatRevokeGrantError({ ...groupGrant, groupName: null })).toBe(
    "This group still has access to this folder. Try again.",
  );

  expect(formatRevokeGrantError({ ...groupGrant, groupName: "   " })).toBe(
    "This group still has access to this folder. Try again.",
  );
});
