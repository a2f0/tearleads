import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import type { ComponentProps } from "react";
import { makeGroup } from "../../../src/mini-apps/org-manager/grants/grantFixtures.testUtils";
import { GroupDetailSection } from "../../../src/mini-apps/org-manager/groups/GroupDetailSection";
import { withOrgManagerRoute } from "./orgManagerRoute";

/** The built-in Admins group, with one member. */
export function createGroupFixture(
  overrides: Partial<OrganizationGroupSummary> = {},
): OrganizationGroupSummary {
  return makeGroup({
    currentState: {
      keyEpoch: 2,
      keyFingerprint: "group-key-fingerprint",
      memberCount: 1,
      stateHash: "group-state-hash",
      version: 3,
    },
    groupId: "550e8400-e29b-41d4-a716-446655440010",
    isBuiltin: true,
    name: "Admins",
    organizationId: "organization-1",
    ...overrides,
  });
}

/** A group's detail page, opened at its members. */
export const RoutedGroupDetailSection = withOrgManagerRoute(
  GroupDetailSection,
  { groupId: "group-1", tab: "members", view: "groups" },
);

/** The Admins group read by somebody who can change nothing. */
export function makeGroupDetailProps(
  overrides: Partial<ComponentProps<typeof RoutedGroupDetailSection>> = {},
): ComponentProps<typeof RoutedGroupDetailSection> {
  return {
    addUser: () => undefined,
    addUserId: "",
    addableUsers: [],
    canMutateSelectedGroup: false,
    canRevokeGrants: false,
    directory: null,
    grants: null,
    grantsPending: false,
    groupPolicyHistory: null,
    memberGroupId: null,
    members: null,
    memberUserIds: new Set(),
    mutating: false,
    openGrantRoute: () => undefined,
    openGroupContextMenu: () => undefined,
    openRosterUser: () => undefined,
    pending: false,
    removeMember: () => undefined,
    revokeGrant: () => undefined,
    selectedGroup: createGroupFixture(),
    setAddUserId: () => undefined,
    userId: "user-1",
    ...overrides,
  };
}
