import { expect, test } from "bun:test";
import {
  isListOrganizationGroupsResponse,
  isOrganizationContainerGrantsResponse,
  isOrganizationDirectoryResponse,
  isOrganizationGroupContainersResponse,
  isOrganizationProfileResponse,
  isOrganizationUserDetailResponse,
} from "./index";
import {
  createOrganizationContainerGrantFixture,
  createOrganizationDirectoryUserFixture,
} from "./response.testFixtures";

test("organization manager responses", () => {
  expect(
    isOrganizationDirectoryResponse({
      organizationId: "org-1",
      profileDocumentId: null,
      currentUser: { isOrgAdmin: true },
      users: [createOrganizationDirectoryUserFixture()],
    }),
  ).toBe(true);
  expect(
    isOrganizationDirectoryResponse({
      organizationId: "org-1",
      currentUser: { isOrgAdmin: false },
      users: [{ userId: "user-1" }],
    }),
  ).toBe(false);
  expect(
    isOrganizationProfileResponse({
      organizationId: "org-1",
      profileDocumentId: "profile-document-1",
    }),
  ).toBe(true);
  expect(isOrganizationProfileResponse({ organizationId: "org-1" })).toBe(
    false,
  );

  expect(
    isListOrganizationGroupsResponse({
      organizationId: "org-1",
      memberGroupId: "member-group-1",
      groups: [
        {
          groupId: "group-1",
          organizationId: "org-1",
          name: "Operators",
          createdAt: new Date().toISOString(),
          isBuiltin: false,
          currentState: {
            stateHash: "state-hash",
            version: 1,
            keyEpoch: 1,
            keyFingerprint: "key-fingerprint",
            memberCount: 1,
          },
        },
      ],
    }),
  ).toBe(true);
  expect(
    isListOrganizationGroupsResponse({
      organizationId: "org-1",
      groups: [],
    }),
  ).toBe(false);
  expect(
    isListOrganizationGroupsResponse({
      organizationId: "org-1",
      groups: [{ groupId: "group-1", currentState: { memberCount: -1 } }],
    }),
  ).toBe(false);

  expect(
    isOrganizationGroupContainersResponse({
      organizationId: "org-1",
      groupId: "group-1",
      containers: [
        {
          accessLevel: "admin",
          containerId: "container-1",
          createdAt: new Date().toISOString(),
          depth: 0,
          isBuiltin: false,
          metadataAccessEpoch: 1,
          metadataAccessStateHash: "access-state-hash",
          metadataDocumentId: "metadata-document-1",
          parentId: null,
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
  ).toBe(true);
  expect(
    isOrganizationGroupContainersResponse({
      organizationId: "org-1",
      groupId: "group-1",
      containers: [{ containerId: "container-1", accessLevel: "owner" }],
    }),
  ).toBe(false);

  expect(
    isOrganizationContainerGrantsResponse({
      organizationId: "org-1",
      grants: [createOrganizationContainerGrantFixture()],
    }),
  ).toBe(true);
  expect(
    isOrganizationContainerGrantsResponse({
      organizationId: "org-1",
      grants: [{ containerId: "container-1", subjectType: "team" }],
    }),
  ).toBe(false);

  expect(
    isOrganizationUserDetailResponse({
      organizationId: "org-1",
      user: createOrganizationDirectoryUserFixture({
        disabledAt: new Date().toISOString(),
        disabledByUserId: "admin-1",
        profileDocumentId: "profile-document-1",
        status: "disabled",
      }),
      groups: [
        {
          groupId: "group-1",
          organizationId: "org-1",
          name: "Operators",
          createdAt: new Date().toISOString(),
          isBuiltin: false,
          currentState: null,
        },
      ],
      grants: {
        directGrants: [],
        groupGrants: [createOrganizationContainerGrantFixture()],
      },
    }),
  ).toBe(true);
  expect(
    isOrganizationUserDetailResponse({
      organizationId: "org-1",
      user: { userId: "user-1" },
      groups: [],
      grants: {
        directGrants: [],
        groupGrants: [],
      },
    }),
  ).toBe(false);
});
