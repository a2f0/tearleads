import { afterEach, expect, test } from "bun:test";
import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { withOrgManagerRoute } from "../../../../test/helpers/org-manager/orgManagerRoute";
import { AppFeatureFlagsProvider } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import type { NamedGrant, NamedGrants } from "../grants/namedGrants";
import { ORG_MANAGER_LABELS } from "../labels";
import type { OrgManagerGrantRouteRef } from "../routes";
import { GroupDetailSection } from "./GroupDetailSection";

const RoutedGroupDetailSection = withOrgManagerRoute(GroupDetailSection, {
  groupId: "group-1",
  tab: "members",
  view: "groups",
});

afterEach(cleanup);

const adminsGroup: OrganizationGroupSummary = {
  createdAt: "2026-05-20T12:00:00.000Z",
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
  nameUnreadable: false,
  organizationId: "organization-1",
};

const otherGroup: OrganizationGroupSummary = {
  ...adminsGroup,
  groupId: "550e8400-e29b-41d4-a716-446655440011",
  isBuiltin: false,
  name: "Auditors",
};

function groupGrantFixture(
  overrides: Partial<NamedGrant> & {
    containerDisplayName: string;
    containerId: string;
    subjectId: string;
  },
): NamedGrant {
  return {
    accessLevel: "admin",
    createdAt: "2026-05-20T12:00:00.000Z",
    depth: 0,
    groupId: overrides.subjectType === "user" ? null : overrides.subjectId,
    groupName: overrides.subjectType === "user" ? null : "Admins",
    isBuiltin: false,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "access-state-hash",
    metadataDocumentId: null,
    parentId: null,
    personName: null,
    signingKeyFingerprint: null,
    subjectType: "group",
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: overrides.subjectType === "user" ? overrides.subjectId : null,
    ...overrides,
  };
}

function groupDetailElement(
  overrides: Partial<Parameters<typeof RoutedGroupDetailSection>[0]> = {},
) {
  return (
    <AppFeatureFlagsProvider>
      <RoutedGroupDetailSection
        addUser={() => undefined}
        addUserId=""
        addableUsers={[]}
        canMutateSelectedGroup={false}
        canRevokeGrants={false}
        directory={null}
        grants={null}
        grantsPending={false}
        groupPolicyHistory={null}
        memberGroupId={null}
        members={null}
        memberUserIds={new Set()}
        mutating={false}
        openGrantRoute={() => undefined}
        openGroupContextMenu={() => undefined}
        openRosterUser={() => undefined}
        pending={false}
        removeMember={() => undefined}
        revokeGrant={() => undefined}
        selectedGroup={adminsGroup}
        setAddUserId={() => undefined}
        userId="user-1"
        {...overrides}
      />
    </AppFeatureFlagsProvider>
  );
}

test("group detail grants tab shows loading and unavailable states", () => {
  const view = render(
    groupDetailElement({ grants: null, grantsPending: true }),
  );

  fireEvent.click(view.getByRole("tab", { name: ORG_MANAGER_LABELS.grants }));
  expect(view.getByText(ORG_MANAGER_LABELS.loadingGrants)).toBeTruthy();

  view.rerender(groupDetailElement({ grants: null, grantsPending: false }));
  expect(view.getByText(ORG_MANAGER_LABELS.grantsUnavailable)).toBeTruthy();
});

test("group detail grants tab filters to the group, hides metadata system grants, opens detail, and revokes", () => {
  const membersGroupId = "group-members";
  const rootAdminsGrant = groupGrantFixture({
    containerDisplayName: "Org Root",
    containerId: "container-root",
    isBuiltin: true,
    subjectId: adminsGroup.groupId,
  });
  const metadataAdminsGrant = groupGrantFixture({
    containerDisplayName: "Org Metadata",
    containerId: "container-metadata",
    isBuiltin: true,
    subjectId: adminsGroup.groupId,
  });
  const metadataMembersGrant = groupGrantFixture({
    containerDisplayName: "Org Metadata",
    containerId: "container-metadata",
    groupName: "Members",
    isBuiltin: true,
    subjectId: membersGroupId,
  });
  const customAdminsGrant = groupGrantFixture({
    accessLevel: "write",
    containerDisplayName: "Roadmap",
    containerId: "container-roadmap",
    isBuiltin: false,
    subjectId: adminsGroup.groupId,
  });
  const otherGroupGrant = groupGrantFixture({
    accessLevel: "read",
    containerDisplayName: "Other Group Folder",
    containerId: "container-other",
    groupName: otherGroup.name,
    subjectId: otherGroup.groupId,
  });
  const userGrant = groupGrantFixture({
    accessLevel: "read",
    containerDisplayName: "Direct User Folder",
    containerId: "container-user",
    personName: "Ada",
    subjectId: "user-ada",
    subjectType: "user",
  });
  const allGrants: NamedGrants = {
    grants: [
      rootAdminsGrant,
      metadataAdminsGrant,
      metadataMembersGrant,
      customAdminsGrant,
      otherGroupGrant,
      userGrant,
    ],
    organizationId: adminsGroup.organizationId,
  };
  const openedGrantRefs: OrgManagerGrantRouteRef[] = [];
  const revokedGrants: NamedGrant[] = [];

  const view = render(
    groupDetailElement({
      canRevokeGrants: true,
      grants: allGrants,
      memberGroupId: membersGroupId,
      openGrantRoute: (grantRef) => openedGrantRefs.push(grantRef),
      revokeGrant: (grant) => revokedGrants.push(grant),
    }),
  );

  fireEvent.click(view.getByRole("tab", { name: ORG_MANAGER_LABELS.grants }));

  expect(view.getByText("Org Root")).toBeTruthy();
  expect(view.getByText("Roadmap")).toBeTruthy();
  expect(view.queryByText("Org Metadata")).toBeNull();
  expect(view.queryByText("Other Group Folder")).toBeNull();
  expect(view.queryByText("Direct User Folder")).toBeNull();
  expect(
    view.queryByRole("columnheader", { name: ORG_MANAGER_LABELS.principal }),
  ).toBeNull();

  fireEvent.click(view.getByText("Roadmap"));
  expect(openedGrantRefs).toEqual([
    {
      containerId: customAdminsGrant.containerId,
      subjectId: customAdminsGrant.subjectId,
      subjectType: "group",
    },
  ]);

  // Each row action button is uniquely named by its folder.
  fireEvent.click(
    view.getByRole("button", {
      name: `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} Roadmap`,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: ORG_MANAGER_LABELS.revoke }),
  );
  expect(revokedGrants).toEqual([customAdminsGrant]);

  fireEvent.click(
    view.getByRole("button", {
      name: `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} Org Root`,
    }),
  );
  expect(
    screen
      .getByRole("button", { name: ORG_MANAGER_LABELS.revoke })
      .hasAttribute("disabled"),
  ).toBe(true);

  // Switching to another group resets the grant row menu instead of carrying it over.
  view.rerender(
    groupDetailElement({
      canRevokeGrants: true,
      grants: allGrants,
      memberGroupId: membersGroupId,
      selectedGroup: otherGroup,
    }),
  );
  expect(
    screen.queryByRole("button", { name: ORG_MANAGER_LABELS.revoke }),
  ).toBeNull();
  expect(view.getByText("Other Group Folder")).toBeTruthy();
  expect(view.queryByText("Roadmap")).toBeNull();
});
