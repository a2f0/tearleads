import { afterEach, expect, test } from "bun:test";
import type {
  OrganizationGroupMembers,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import { createDirectoryFixture } from "../../../../test/helpers/org-manager/directoryFixtures";
import { ORG_MANAGER_LABELS } from "../labels";
import { GroupDetailSection } from "./GroupDetailSection";
import { GroupListSection } from "./GroupTable";
import { GROUP_LABELS } from "./groupLabels";

afterEach(cleanup);

const group: OrganizationGroupSummary = {
  createdAt: "2026-05-20T12:00:00.000Z",
  currentState: null,
  groupId: "group-1",
  isBuiltin: false,
  name: "Operators",
  nameUnreadable: false,
  organizationId: "organization-1",
};

function list(pending: boolean) {
  return (
    <GroupListSection
      groups={[]}
      openGroupContextMenu={() => undefined}
      pending={pending}
      selectedGroupId={null}
      selectGroup={() => undefined}
    />
  );
}

function detail(pending: boolean, members: OrganizationGroupMembers | null) {
  return (
    <GroupDetailSection
      addableUsers={[]}
      addUser={() => undefined}
      addUserId=""
      canMutateSelectedGroup={false}
      canRevokeGrants={false}
      directory={createDirectoryFixture()}
      grants={null}
      grantsPending={false}
      groupPolicyHistory={null}
      memberGroupId={null}
      members={members}
      memberUserIds={new Set()}
      mutating={false}
      openGrantRoute={() => undefined}
      openGroupContextMenu={() => undefined}
      openPolicyVersion={() => undefined}
      openRosterUser={() => undefined}
      pending={pending}
      policyStateHash={null}
      removeMember={() => undefined}
      revokeGrant={() => undefined}
      selectedGroup={group}
      selectTab={() => undefined}
      setAddUserId={() => undefined}
      tab="members"
      userId={null}
    />
  );
}

test("an empty groups list says it is loading until it has loaded", () => {
  const view = render(list(true));
  expect(view.getByText(GROUP_LABELS.loadingGroups)).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.noGroups)).toBeNull();

  view.rerender(list(false));
  expect(view.queryByText(GROUP_LABELS.loadingGroups)).toBeNull();
  expect(view.getByText(ORG_MANAGER_LABELS.noGroups)).toBeTruthy();
});

test("an opened group says its members are loading until they have loaded", () => {
  const view = render(detail(true, null));
  expect(view.getByText(GROUP_LABELS.loadingMembers)).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.noGroupMembers)).toBeNull();

  view.rerender(detail(false, null));
  expect(view.queryByText(GROUP_LABELS.loadingMembers)).toBeNull();
  expect(view.getByText(ORG_MANAGER_LABELS.noGroupMembers)).toBeTruthy();
});

test("a refresh keeps showing the members it already has", () => {
  const members: OrganizationGroupMembers = {
    groupId: group.groupId,
    members: [{ role: "member", userId: "user-1" }],
    organizationId: group.organizationId,
  };
  const view = render(detail(true, members));
  expect(view.queryByText(GROUP_LABELS.loadingMembers)).toBeNull();
  expect(view.getByText("user-1")).toBeTruthy();
});
