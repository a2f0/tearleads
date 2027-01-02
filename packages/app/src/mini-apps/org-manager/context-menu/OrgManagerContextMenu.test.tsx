import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { recordClipboardWrites } from "../../../../test/helpers/clipboard";
import {
  flushIdentityLinkResolution,
  TestIdentityLinkResolver,
} from "../../../../test/helpers/identity/identityLinkResolverTestKit";
import { undoAfterEach } from "../../../../test/helpers/undoAfterEach";
import { COPY_IDENTITY_LINK_LABEL } from "../../../components/identity/CopyIdentityLinkMenuItem";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  OrgManagerContextMenuLayer,
  type OrgManagerContextMenuTarget,
} from "./OrgManagerContextMenu";

const restores = undoAfterEach();

const VERIFIED_LINK = "https://app.example.test/app/contacts/import/ada";
const VERIFIED_LINKS = { "user-1": VERIFIED_LINK };
const ROSTER_USER = { kind: "directory-user", userId: "user-1" } as const;

type LayerProps = ComponentProps<typeof OrgManagerContextMenuLayer>;

/** The menu of `id`, which closes as it does in the app. */
function OpenMenu({
  id,
  ...layer
}: Omit<LayerProps, "closeContextMenu" | "contextMenu"> & {
  id: OrgManagerContextMenuTarget;
}) {
  const [contextMenu, setContextMenu] = useState<LayerProps["contextMenu"]>({
    id,
    position: { x: 12, y: 34 },
  });
  return (
    <TestIdentityLinkResolver links={VERIFIED_LINKS}>
      <OrgManagerContextMenuLayer
        {...layer}
        closeContextMenu={() => setContextMenu(null)}
        contextMenu={contextMenu}
      />
    </TestIdentityLinkResolver>
  );
}

/** Opens a menu to someone who may do everything, and lists what they do. */
function openMenu(
  id: OrgManagerContextMenuTarget,
  overrides: Partial<LayerProps> = {},
) {
  const calls: string[] = [];
  const view = render(
    <OpenMenu
      canCreateGroup
      canDisableContextMenuRosterUser
      canEditContextMenuRosterUser
      canImportRosterUser
      contextMenuRosterUserAskedToLeave={false}
      disableRosterUser={(userId) => calls.push(`disable ${userId}`)}
      id={id}
      importRosterUserIntoContacts={(userId) => calls.push(`import ${userId}`)}
      loading={false}
      mutating={false}
      openCreateGroupDialog={() => calls.push("new group")}
      openImportUserDialog={() => calls.push("import user")}
      openRosterUser={(userId) => calls.push(`open ${userId}`)}
      openRosterUserForEditing={(userId) => calls.push(`edit ${userId}`)}
      {...overrides}
    />,
  );
  return {
    calls,
    findItem: (name: string) => view.findByRole("button", { name }),
    item: (name: string) => view.queryByRole("button", { name }),
  };
}

test.each([
  ["directory", ORG_MANAGER_LABELS.importUserAction, "import user"],
  ["groups", ORG_MANAGER_LABELS.newGroupAction, "new group"],
  [ROSTER_USER, ORG_MANAGER_LABELS.openRosterEntryAction, "open user-1"],
  [ROSTER_USER, ORG_MANAGER_LABELS.editRosterEntryAction, "edit user-1"],
  [ROSTER_USER, ORG_MANAGER_LABELS.disableRosterEntryAction, "disable user-1"],
  [
    ROSTER_USER,
    ORG_MANAGER_LABELS.importRosterEntryIntoContactsAction,
    "import user-1",
  ],
] as const)("the menu of %j does %j and closes", async (id, label, call) => {
  const { calls, findItem, item } = openMenu(id);

  fireEvent.click(await findItem(label));

  expect(calls).toEqual([call]);
  expect(item(label)).toBeNull();
});

test.each<[OrgManagerContextMenuTarget, string, Partial<LayerProps>]>([
  [
    "directory",
    ORG_MANAGER_LABELS.importUserAction,
    { canImportRosterUser: false },
  ],
  ["groups", ORG_MANAGER_LABELS.newGroupAction, { canCreateGroup: false }],
  [
    ROSTER_USER,
    ORG_MANAGER_LABELS.editRosterEntryAction,
    { canEditContextMenuRosterUser: false },
  ],
  [
    ROSTER_USER,
    ORG_MANAGER_LABELS.disableRosterEntryAction,
    { canDisableContextMenuRosterUser: false },
  ],
  [ROSTER_USER, ORG_MANAGER_LABELS.openRosterEntryAction, { loading: true }],
  [ROSTER_USER, ORG_MANAGER_LABELS.openRosterEntryAction, { mutating: true }],
])("the menu of %j dims %j with %j", async (id, label, overrides) => {
  const { calls, findItem } = openMenu(id, overrides);
  const action = await findItem(label);

  expect(action.hasAttribute("disabled")).toBe(true);
  fireEvent.click(action);
  expect(calls).toEqual([]);
});

test("a member who asked to leave is removed by approving the request", async () => {
  const { calls, findItem, item } = openMenu(ROSTER_USER, {
    contextMenuRosterUserAskedToLeave: true,
  });

  expect(item(ORG_MANAGER_LABELS.disableRosterEntryAction)).toBeNull();
  fireEvent.click(await findItem(ORG_MANAGER_LABELS.approveLeaveRequestAction));
  expect(calls).toEqual(["disable user-1"]);
});

test("the menu of a verified user copies their identity link", async () => {
  const copied = recordClipboardWrites(restores);
  const { findItem, item } = openMenu(ROSTER_USER);

  fireEvent.click(await findItem(COPY_IDENTITY_LINK_LABEL));

  expect(copied).toEqual([VERIFIED_LINK]);
  expect(item(COPY_IDENTITY_LINK_LABEL)).toBeNull();
});

test("the menu of an unverified user has no identity link", async () => {
  recordClipboardWrites(restores);
  const { item } = openMenu({ kind: "directory-user", userId: "user-2" });

  await flushIdentityLinkResolution();
  expect(item(ORG_MANAGER_LABELS.openRosterEntryAction)).not.toBeNull();
  expect(item(COPY_IDENTITY_LINK_LABEL)).toBeNull();
});
