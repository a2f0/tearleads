import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import {
  flushIdentityLinkResolution,
  mockClipboardWrites,
  TestIdentityLinkResolver,
} from "../../../../test/helpers/identity/identityLinkResolverTestKit";
import { COPY_IDENTITY_LINK_LABEL } from "../../../components/identity/CopyIdentityLinkMenuItem";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  OrgManagerContextMenuLayer,
  type OrgManagerContextMenuState,
} from "./OrgManagerContextMenu";

afterEach(() => cleanup());

const VERIFIED_LINK = "https://app.example.test/app/contacts/import/ada";
const VERIFIED_LINKS = { "user-1": VERIFIED_LINK };

function ContextMenuLayerHarness(params: {
  canDisableContextMenuRosterUser?: boolean | undefined;
  canEditContextMenuRosterUser?: boolean | undefined;
  canCreateGroup?: boolean | undefined;
  canImportRosterUser?: boolean | undefined;
  contextMenu: OrgManagerContextMenuState;
  contextMenuRosterUserAskedToLeave?: boolean | undefined;
  disableRosterUser?: ((userId: string) => void) | undefined;
  importRosterUserIntoContacts?: ((userId: string) => void) | undefined;
  openCreateGroupDialog?: (() => void) | undefined;
  openImportUserDialog?: (() => void) | undefined;
  openRosterUser?: ((userId: string) => void) | undefined;
  openRosterUserForEditing?: ((userId: string) => void) | undefined;
}) {
  const [contextMenu, setContextMenu] =
    useState<OrgManagerContextMenuState | null>(params.contextMenu);

  return (
    <TestIdentityLinkResolver links={VERIFIED_LINKS}>
      <OrgManagerContextMenuLayer
        canCreateGroup={params.canCreateGroup ?? true}
        canDisableContextMenuRosterUser={
          params.canDisableContextMenuRosterUser ?? true
        }
        canEditContextMenuRosterUser={
          params.canEditContextMenuRosterUser ?? true
        }
        canImportRosterUser={params.canImportRosterUser ?? true}
        closeContextMenu={() => setContextMenu(null)}
        contextMenu={contextMenu}
        contextMenuRosterUserAskedToLeave={
          params.contextMenuRosterUserAskedToLeave ?? false
        }
        disableRosterUser={params.disableRosterUser ?? (() => undefined)}
        importRosterUserIntoContacts={
          params.importRosterUserIntoContacts ?? (() => undefined)
        }
        loading={false}
        mutating={false}
        openCreateGroupDialog={
          params.openCreateGroupDialog ?? (() => undefined)
        }
        openImportUserDialog={params.openImportUserDialog ?? (() => undefined)}
        openRosterUser={params.openRosterUser ?? (() => undefined)}
        openRosterUserForEditing={
          params.openRosterUserForEditing ?? (() => undefined)
        }
      />
    </TestIdentityLinkResolver>
  );
}

test("org manager roster context menu opens import user", () => {
  let importCount = 0;
  const view = render(
    <ContextMenuLayerHarness
      contextMenu={{
        id: "directory",
        position: { x: 12, y: 34 },
      }}
      openImportUserDialog={() => {
        importCount += 1;
      }}
    />,
  );

  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.importUserAction }),
  );

  expect(importCount).toBe(1);
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.importUserAction }),
  ).toBeNull();
});

test("org manager groups context menu opens new group dialog", () => {
  let createCount = 0;
  const view = render(
    <ContextMenuLayerHarness
      contextMenu={{
        id: "groups",
        position: { x: 12, y: 34 },
      }}
      openCreateGroupDialog={() => {
        createCount += 1;
      }}
    />,
  );

  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.newGroupAction }),
  );

  expect(createCount).toBe(1);
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.newGroupAction }),
  ).toBeNull();
});

test("org manager roster row context menu opens, edits, disables, and imports users", () => {
  const openedUserIds: string[] = [];
  const editedUserIds: string[] = [];
  const disabledUserIds: string[] = [];
  const importedUserIds: string[] = [];
  const contextMenu = {
    id: { kind: "directory-user", userId: "user-1" },
    position: { x: 12, y: 34 },
  } satisfies OrgManagerContextMenuState;
  const view = render(
    <ContextMenuLayerHarness
      contextMenu={contextMenu}
      importRosterUserIntoContacts={(userId) => {
        importedUserIds.push(userId);
      }}
      openRosterUser={(userId) => {
        openedUserIds.push(userId);
      }}
      openRosterUserForEditing={(userId) => {
        editedUserIds.push(userId);
      }}
      disableRosterUser={(userId) => {
        disabledUserIds.push(userId);
      }}
    />,
  );

  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.openRosterEntryAction,
    }),
  );
  expect(openedUserIds).toEqual(["user-1"]);

  view.rerender(
    <ContextMenuLayerHarness
      key="edit"
      contextMenu={contextMenu}
      importRosterUserIntoContacts={(userId) => {
        importedUserIds.push(userId);
      }}
      openRosterUser={(userId) => {
        openedUserIds.push(userId);
      }}
      openRosterUserForEditing={(userId) => {
        editedUserIds.push(userId);
      }}
    />,
  );
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.editRosterEntryAction,
    }),
  );
  expect(editedUserIds).toEqual(["user-1"]);

  view.rerender(
    <ContextMenuLayerHarness
      key="disable"
      contextMenu={contextMenu}
      importRosterUserIntoContacts={(userId) => {
        importedUserIds.push(userId);
      }}
      openRosterUser={(userId) => {
        openedUserIds.push(userId);
      }}
      openRosterUserForEditing={(userId) => {
        editedUserIds.push(userId);
      }}
      disableRosterUser={(userId) => {
        disabledUserIds.push(userId);
      }}
    />,
  );
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.disableRosterEntryAction,
    }),
  );
  expect(disabledUserIds).toEqual(["user-1"]);

  view.rerender(
    <ContextMenuLayerHarness
      key="import"
      contextMenu={contextMenu}
      importRosterUserIntoContacts={(userId) => {
        importedUserIds.push(userId);
      }}
      openRosterUser={(userId) => {
        openedUserIds.push(userId);
      }}
      openRosterUserForEditing={(userId) => {
        editedUserIds.push(userId);
      }}
      disableRosterUser={(userId) => {
        disabledUserIds.push(userId);
      }}
    />,
  );
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.importRosterEntryIntoContactsAction,
    }),
  );

  expect(importedUserIds).toEqual(["user-1"]);
});

test("org manager roster row context menu disables the disable action when unavailable", () => {
  const disabledUserIds: string[] = [];
  const view = render(
    <ContextMenuLayerHarness
      canDisableContextMenuRosterUser={false}
      contextMenu={{
        id: { kind: "directory-user", userId: "user-1" },
        position: { x: 12, y: 34 },
      }}
      disableRosterUser={(userId) => {
        disabledUserIds.push(userId);
      }}
    />,
  );

  const disableButton = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.disableRosterEntryAction,
  }) as HTMLButtonElement;

  expect(disableButton.disabled).toBe(true);
  fireEvent.click(disableButton);
  expect(disabledUserIds).toEqual([]);
});

test("a member who asked to leave is removed by approving the request", () => {
  const disabledUserIds: string[] = [];
  const view = render(
    <ContextMenuLayerHarness
      contextMenu={{
        id: { kind: "directory-user", userId: "user-1" },
        position: { x: 12, y: 34 },
      }}
      contextMenuRosterUserAskedToLeave
      disableRosterUser={(userId) => {
        disabledUserIds.push(userId);
      }}
    />,
  );

  expect(
    view.queryByRole("button", {
      name: ORG_MANAGER_LABELS.disableRosterEntryAction,
    }),
  ).toBeNull();
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.approveLeaveRequestAction,
    }),
  );
  expect(disabledUserIds).toEqual(["user-1"]);
});

test("org manager roster user menu copies a verified user's identity link", async () => {
  const clipboard = mockClipboardWrites();
  try {
    const view = render(
      <ContextMenuLayerHarness
        contextMenu={{
          id: { kind: "directory-user", userId: "user-1" },
          position: { x: 12, y: 34 },
        }}
      />,
    );

    fireEvent.click(
      await view.findByRole("button", { name: COPY_IDENTITY_LINK_LABEL }),
    );

    expect(clipboard.writes).toEqual([VERIFIED_LINK]);
    expect(
      view.queryByRole("button", { name: COPY_IDENTITY_LINK_LABEL }),
    ).toBeNull();
  } finally {
    clipboard.restore();
  }
});

test("org manager roster user menu omits the identity link for an unverified user", async () => {
  const clipboard = mockClipboardWrites();
  try {
    const view = render(
      <ContextMenuLayerHarness
        contextMenu={{
          id: { kind: "directory-user", userId: "user-2" },
          position: { x: 12, y: 34 },
        }}
      />,
    );

    await flushIdentityLinkResolution();
    expect(
      view.getByRole("button", {
        name: ORG_MANAGER_LABELS.openRosterEntryAction,
      }),
    ).toBeTruthy();
    expect(
      view.queryByRole("button", { name: COPY_IDENTITY_LINK_LABEL }),
    ).toBeNull();
  } finally {
    clipboard.restore();
  }
});
