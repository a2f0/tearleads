import { expect, test } from "bun:test";
import { brokenCopies } from "../brokenCopies.testUtils";
import { isOrganizationReadModelResponse } from "./organizationReadModel";
import {
  directory,
  grant,
  grants,
  groupMemberships,
  groups,
  organizationId,
  organizationPolicy,
} from "./organizationReadModel.testFixtures";

test("validates organization read-model snapshots and deltas", () => {
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "snapshot",
      organizationId,
      nextCursor: "cursor-1",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        directory,
        grants,
        groupMemberships,
        groups,
        organizationPolicy,
      },
    }),
  ).toBe(true);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: false },
      lanes: { grants, groupMemberships, organizationPolicy },
    }),
  ).toBe(true);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {},
    }),
  ).toBe(true);
});

test("refuses a read model with a malformed row without throwing", () => {
  const lanes = {
    directory,
    grants,
    groupMemberships,
    groups,
    organizationPolicy,
  };
  const answer = {
    version: 6,
    mode: "snapshot",
    organizationId,
    nextCursor: "cursor-1",
    hasMore: false,
    currentUser: { isOrgAdmin: true },
    lanes,
  };
  expect(isOrganizationReadModelResponse(answer)).toBe(true);
  for (const malformed of [
    { grants: { ...grants, grants: [null] } },
    { groups: { ...groups, groups: [null] } },
    { groupMemberships: { ...groupMemberships, groups: [{}] } },
  ]) {
    const broken = { ...answer, lanes: { ...lanes, ...malformed } };
    expect(isOrganizationReadModelResponse(broken)).toBe(false);
  }
  for (const broken of brokenCopies(answer)) {
    expect(() => isOrganizationReadModelResponse(broken)).not.toThrow();
  }
});

test("rejects legacy protocols and incomplete snapshots", () => {
  // v5 allowed organization subjects in the grants lane. Version 6 is a
  // flag-day reset that must reject both that wire version and its removed
  // cross-organization grant shape.
  expect(
    isOrganizationReadModelResponse({
      version: 5,
      mode: "snapshot",
      organizationId,
      nextCursor: "cursor-v5",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        directory,
        grants: {
          organizationId,
          grants: [
            {
              ...grant,
              groupId: null,

              organizationName: "Organization B",
              subjectId: "organization-2",
              subjectType: "organization",
            },
          ],
        },
        groupMemberships,
        groups,
        organizationPolicy,
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        groups: {
          ...groups,
          groups: [
            {
              ...groups.groups[0],
              currentState: {
                stateHash: "group-state-1",
                version: 1,
                keyEpoch: 1,
                memberCount: 1,
              },
            },
          ],
        },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "snapshot",
      organizationId,
      nextCursor: "cursor-1",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: { directory, groups },
    }),
  ).toBe(false);
});

test("rejects cross-organization or malformed read-model lanes", () => {
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        groups: { ...groups, organizationId: "organization-2" },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        organizationPolicy: {
          ...organizationPolicy,
          organizationId: "organization-2",
        },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        organizationPolicy: {
          ...organizationPolicy,
          currentState: {
            ...organizationPolicy.currentState,
            unexpected: true,
          },
        },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: { grants: { ...grants, organizationId: "organization-2" } },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        groupMemberships: {
          ...groupMemberships,
          organizationId: "organization-2",
        },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        groupMemberships: {
          ...groupMemberships,
          groups: [
            {
              ...groupMemberships.groups[0],
              stateHash: "",
            },
          ],
        },
      },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: { groups: { ...groups, memberships: [] } },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        groups: {
          ...groups,
          groups: [
            {
              groupId: "group-1",
              organizationId: "organization-2",

              createdAt: "2026-07-16T00:00:00.000Z",
              isBuiltin: false,
              currentState: null,
            },
          ],
        },
      },
    }),
  ).toBe(false);
});

test("rejects ambiguous group-membership lane data", () => {
  const membershipGroup = groupMemberships.groups[0];
  if (!membershipGroup) {
    throw new Error("expected membership group fixture");
  }
  const duplicateMemberGroup = {
    ...membershipGroup,
    members: [membershipGroup.members[0], membershipGroup.members[0]],
  };
  const invalidLanes = [
    { ...groupMemberships, groups: [membershipGroup, membershipGroup] },
    {
      ...groupMemberships,
      deletedGroupIds: ["deleted-group-1", "deleted-group-1"],
      groups: [],
    },
    {
      ...groupMemberships,
      deletedGroupIds: [membershipGroup.groupId],
    },
    { ...groupMemberships, deletedGroupIds: [""], groups: [] },
    { ...groupMemberships, groups: [duplicateMemberGroup] },
    // Member public keys belong to the directory lane only.
    {
      ...groupMemberships,
      groups: [
        {
          ...membershipGroup,
          members: [{ ...membershipGroup.members[0], signingPublicKey: "k" }],
        },
      ],
    },
  ];

  for (const groupMembershipLane of invalidLanes) {
    expect(
      isOrganizationReadModelResponse({
        version: 6,
        mode: "delta",
        organizationId,
        nextCursor: "cursor-2",
        hasMore: false,
        currentUser: { isOrgAdmin: true },
        lanes: { groupMemberships: groupMembershipLane },
      }),
    ).toBe(false);
  }

  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "snapshot",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        directory,
        grants,
        groupMemberships: {
          ...groupMemberships,
          deletedGroupIds: ["deleted-group-1"],
        },
        groups,
        organizationPolicy,
      },
    }),
  ).toBe(false);
});

test("rejects ambiguous or malformed grants", () => {
  const invalidGrants = [
    { ...grants, grants: [grant, grant] },
    { ...grants, grants: [{ ...grant, groupId: "group-2" }] },
    { ...grants, grants: [{ ...grant, signingKeyFingerprint: "unexpected" }] },
    { ...grants, grants: [{ ...grant, unexpected: true }] },
  ];

  for (const grantsLane of invalidGrants) {
    expect(
      isOrganizationReadModelResponse({
        version: 6,
        mode: "delta",
        organizationId,
        nextCursor: "cursor-2",
        hasMore: false,
        currentUser: { isOrgAdmin: true },
        lanes: { grants: grantsLane },
      }),
    ).toBe(false);
  }
});

test("rejects invalid envelopes and legacy fields", () => {
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {},
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: { grants: [] },
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {},
      legacyDirectory: null,
    }),
  ).toBe(false);
});

test("requires requester metadata only at the response top level", () => {
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "delta",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      lanes: {},
    }),
  ).toBe(false);
  expect(
    isOrganizationReadModelResponse({
      version: 6,
      mode: "snapshot",
      organizationId,
      nextCursor: "cursor-2",
      hasMore: false,
      currentUser: { isOrgAdmin: true },
      lanes: {
        directory: {
          ...directory,
          currentUser: { isOrgAdmin: true },
        },
        grants,
        groupMemberships,
        groups,
        organizationPolicy,
      },
    }),
  ).toBe(false);
});
