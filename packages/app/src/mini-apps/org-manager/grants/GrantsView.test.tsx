import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ORG_MANAGER_LABELS } from "../labels";
import { GrantsView } from "./GrantsView";
import type { NamedGrant } from "./namedGrants";

afterEach(() => cleanup());

const grant: NamedGrant = {
  accessLevel: "read",
  containerDisplayName: "Root",
  containerId: "container-1",
  createdAt: "2026-05-20T12:00:00.000Z",
  depth: 0,
  groupId: "group-1",
  groupName: "Readers",
  isBuiltin: false,
  metadataAccessEpoch: 1,
  metadataAccessStateHash: "access-state-hash",
  metadataDocumentId: null,
  parentId: null,
  personName: null,
  signingKeyFingerprint: null,
  subjectId: "group-1",
  subjectType: "group",
  updatedAt: "2026-05-20T12:00:00.000Z",
  userId: null,
};

function renderGrantDetail(
  selected: NamedGrant,
  openGroupRoute: (groupId: string) => void = () => undefined,
) {
  return render(
    <GrantsView
      canRevokeGrants
      memberGroupId={null}
      grants={{ grants: [selected], organizationId: "org-1" }}
      pending={false}
      mutating={false}
      openGrantRoute={() => undefined}
      openGroupRoute={openGroupRoute}
      revokeGrant={() => undefined}
      selectedGrant={selected}
      selectedGrantRef={{
        containerId: selected.containerId,
        subjectId: selected.subjectId,
        subjectType: selected.subjectType,
      }}
    />,
  );
}

test("org manager grant detail links group grants to their group", () => {
  const openedGroupIds: string[] = [];
  const view = renderGrantDetail(grant, (groupId) =>
    openedGroupIds.push(groupId),
  );

  expect(view.getAllByText(ORG_MANAGER_LABELS.grantDetail).length).toBe(2);
  const detailTable = view.getByRole("table");
  expect(
    detailTable.classList.contains("mini-app-info-table--borderless"),
  ).toBe(true);
  expect(view.queryByText(ORG_MANAGER_LABELS.signingKey)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Readers" }));

  expect(openedGroupIds).toEqual(["group-1"]);
});

test("org manager grant detail shows signing keys for user grants", () => {
  const signingKeyFingerprint = "user-signing-key-fingerprint";
  const userGrant: NamedGrant = {
    ...grant,
    groupId: null,
    groupName: null,
    signingKeyFingerprint,
    subjectId: "user-1",
    subjectType: "user",
    userId: "user-1",
  };
  const view = renderGrantDetail(userGrant);

  expect(view.getByText(ORG_MANAGER_LABELS.signingKey)).toBeTruthy();
  expect(view.getByText(signingKeyFingerprint)).toBeTruthy();
});

test("a grant names its person, and says which times are the folder's", () => {
  const person: NamedGrant = {
    ...grant,
    groupId: null,
    groupName: null,
    personName: "Ada Lovelace",
    subjectId: "user-1",
    subjectType: "user",
    userId: "user-1",
  };
  const view = renderGrantDetail(person);
  expect(view.getByText("Ada Lovelace")).toBeTruthy();
  expect(view.getByText("Ada Lovelace / Root")).toBeTruthy();
  expect(view.getByText(ORG_MANAGER_LABELS.folderCreated)).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.created)).toBeNull();
});
