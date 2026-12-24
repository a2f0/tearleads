import { afterEach, beforeEach, expect, test } from "bun:test";
import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import {
  createEngineRuntimeShell,
  type OrganizationDirectory,
  type OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { ContextType, PropsWithChildren } from "react";
import { installProfileEditorRuntime } from "../../../../test/helpers/org-manager/profileEditorHarness";
import { OrgManagerContext } from "../../../stores/org-manager/OrgManagerProvider";
import type { NamedUserDetail } from "../grants/namedGrants";
import { ORG_MANAGER_LABELS } from "../labels";
import { DirectoryView } from "./DirectoryView";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

let closeSdkHost = () => {};
beforeEach(() => {
  const sdk = createEngineRuntimeShell();
  sdk.network.setOnline(false);
  const restoreRuntime = installProfileEditorRuntime(sdk);
  closeSdkHost = () => {
    restoreRuntime();
    sdk.dispose();
  };
});

afterEach(() => {
  cleanup();
  closeSdkHost();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    delete (navigator as { clipboard?: Clipboard }).clipboard;
  }
});

const rosterUser: OrganizationDirectoryUser = {
  createdAt: "2026-05-20T12:00:00.000Z",
  disabledAt: "2026-05-24T12:00:00.000Z",
  disabledByUserId: "550e8400-e29b-41d4-a716-446655440002",
  twoFactorRequired: false,
  encapsulationKeyFingerprint: "encapsulation-fingerprint",
  isPersonalOrganizationOwner: false,
  isSelf: false,
  joinedAt: "2026-05-20T12:00:00.000Z",
  leaveRequest: null,
  profileDocumentId: "550e8400-e29b-41d4-a716-446655440001",
  signingKeyFingerprint: "signing-fingerprint",
  status: "disabled",
  updatedAt: "2026-05-24T12:00:00.000Z",
  userId: "550e8400-e29b-41d4-a716-446655440000",
};

const directory: OrganizationDirectory = {
  currentUser: { isOrgAdmin: true },
  organizationId: "organization-1",
  profileDocumentId: null,
  users: [rosterUser],
};

const detail: NamedUserDetail = {
  grants: {
    directGrants: [],
    groupGrants: [],
  },
  groups: [],
  organizationId: "organization-1",
  user: rosterUser,
};

// Resolving no container keeps the hosted editor from mounting a document store.
const orgManagerActionsStub = {
  ensureRosterProfileContainer: async () => null,
} as unknown as NonNullable<ContextType<typeof OrgManagerContext>>;

function ToolbarProbe() {
  const actions = useWindowTitleBarActions();

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

function TestProviders({ children }: PropsWithChildren) {
  return (
    <OrgManagerContext.Provider value={orgManagerActionsStub}>
      <WindowMenuProvider>
        <ToolbarProbe />
        {children}
      </WindowMenuProvider>
    </OrgManagerContext.Provider>
  );
}

function directoryViewDefaults(): Parameters<typeof DirectoryView>[0] {
  return {
    canImportRosterUser: false,
    canRevokeGrants: false,
    canUpdateSelectedRosterEntry: false,
    closeImportUserDialog: () => undefined,
    twoFactorRequirement: null,
    detail: null,
    directory,
    error: null,
    importRosterUser: () => undefined,
    importUserIdDraft: "",
    isImportUserDialogOpen: false,
    loadingUserDetail: false,
    memberGroupId: null,
    organizationId: directory.organizationId,
    pending: false,
    mutating: false,
    openGrantRoute: () => undefined,
    openGroupRoute: () => undefined,
    profileDisplayNamesByUserId: new Map(),
    revokeGrant: () => undefined,
    rosterProfileEditRequest: null,
    selectedUserId: null,
    selectUser: () => undefined,
    setSelectedProfileDisplayName: () => undefined,
    setImportUserIdDraft: () => undefined,
    syncSeatUserIds: null,
  };
}

function renderDirectoryView(
  props: Partial<Parameters<typeof DirectoryView>[0]> = {},
) {
  return render(<DirectoryView {...directoryViewDefaults()} {...props} />, {
    wrapper: TestProviders,
  });
}

function installClipboardWriteMock(): string[] {
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (value: string) => {
        writes.push(value);
        return Promise.resolve();
      },
    },
  });
  return writes;
}

test("org manager roster view exposes roster metadata", () => {
  // The detail "Back" affordance lives in the shared toolbar (registered by
  // OrgManagerRoutedChrome), not inline in DirectoryView.
  const view = renderDirectoryView({
    detail,
    selectedUserId: rosterUser.userId,
  });

  expect(
    view.queryByRole("table", { name: ORG_MANAGER_LABELS.directory }),
  ).toBeNull();
  expect(view.getByText(ORG_MANAGER_LABELS.disabled)).toBeTruthy();
  expect(view.getByText(ORG_MANAGER_LABELS.disabledAt)).toBeTruthy();
  expect(view.getByText(ORG_MANAGER_LABELS.disabledBy)).toBeTruthy();
  expect(
    view.container.querySelector(
      ".org-manager-roster-row.mini-app-row--framed",
    ),
  ).toBeNull();
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.back }),
  ).toBeNull();
});

test("org manager roster view copies the selected user's id and signing key", () => {
  const clipboardWrites = installClipboardWriteMock();
  const view = renderDirectoryView({
    detail,
    selectedUserId: rosterUser.userId,
  });

  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.copyUserIdAction }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.copySigningKeyAction,
    }),
  );

  expect(clipboardWrites).toEqual([
    rosterUser.userId,
    rosterUser.signingKeyFingerprint,
  ]);
});

test("org manager roster view toggles roster profile editing", async () => {
  const view = renderDirectoryView({
    canUpdateSelectedRosterEntry: true,
    detail,
    selectedUserId: rosterUser.userId,
  });

  // The unresolved profile container keeps the editor on its loading status.
  expect(
    view.getByText(ORG_MANAGER_LABELS.loadingProfileDocument),
  ).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.directory)).toBeNull();

  const editButton = await waitFor(() =>
    view.getByRole("button", { name: ORG_MANAGER_LABELS.edit }),
  );
  fireEvent.click(editButton);

  expect(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.done }),
  ).toBeTruthy();
});

test("org manager roster view opens selected detail in edit mode from edit requests", async () => {
  const view = renderDirectoryView({
    canUpdateSelectedRosterEntry: true,
    detail,
    rosterProfileEditRequest: { key: 1, userId: rosterUser.userId },
    selectedUserId: rosterUser.userId,
  });

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: ORG_MANAGER_LABELS.done }),
    ).toBeTruthy();
  });
});

test("org manager roster detail uses profile names before self fallback labels", () => {
  const selfRosterUser: OrganizationDirectoryUser = {
    ...rosterUser,
    isSelf: true,
  };

  const view = renderDirectoryView({
    detail: { ...detail, user: selfRosterUser },
    directory: { ...directory, users: [selfRosterUser] },
    profileDisplayNamesByUserId: new Map([[selfRosterUser.userId, "Countess"]]),
    selectedUserId: selfRosterUser.userId,
  });

  expect(view.getByText("Countess")).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.self)).toBeNull();
});

test("org manager roster view labels unnamed self users as You", () => {
  const selfRosterUser: OrganizationDirectoryUser = {
    ...rosterUser,
    isSelf: true,
  };

  const view = renderDirectoryView({
    directory: { ...directory, users: [selfRosterUser] },
  });

  expect(view.getByText(ORG_MANAGER_LABELS.self)).toBeTruthy();
  expect(view.queryByText(compactRosterUserId())).toBeNull();
});

test("org manager roster view hides user detail until a user is selected", () => {
  const selections: Array<string | null> = [];

  const view = renderDirectoryView({
    selectUser: (userId) => {
      selections.push(userId);
    },
  });

  expect(
    view.getByRole("table", { name: ORG_MANAGER_LABELS.directory }),
  ).toBeTruthy();
  expect(view.container.querySelector(".org-manager-panel--detail")).toBeNull();
  expect(view.queryByText(ORG_MANAGER_LABELS.disabledAt)).toBeNull();

  fireEvent.click(view.getByText(compactRosterUserId()));
  expect(selections).toEqual([rosterUser.userId]);
});

test("org manager roster view opens import user from whitespace below users", () => {
  let directoryContextMenuCount = 0;
  const view = renderDirectoryView({
    openDirectoryContextMenu: (event) => {
      event.preventDefault();
      directoryContextMenuCount += 1;
    },
  });
  const directorySection = view.getByRole("region", {
    name: ORG_MANAGER_LABELS.directory,
  });

  expect(
    directorySection.classList.contains("org-manager-panel--context-target"),
  ).toBe(true);
  fireEvent.contextMenu(directorySection);

  expect(directoryContextMenuCount).toBe(1);
});

test("org manager roster view does not open import user from user rows", () => {
  let directoryContextMenuCount = 0;
  const view = renderDirectoryView({
    openDirectoryContextMenu: () => {
      directoryContextMenuCount += 1;
    },
  });

  fireEvent.contextMenu(view.getByText(compactRosterUserId()));

  expect(directoryContextMenuCount).toBe(0);
});

test("org manager roster view opens row context menus from user rows", () => {
  let directoryContextMenuCount = 0;
  const rowContextMenuUserIds: string[] = [];
  const view = renderDirectoryView({
    openDirectoryContextMenu: () => {
      directoryContextMenuCount += 1;
    },
    openRosterUserContextMenu: (event, userId) => {
      event.preventDefault();
      rowContextMenuUserIds.push(userId);
    },
  });

  fireEvent.contextMenu(view.getByText(compactRosterUserId()));

  expect(directoryContextMenuCount).toBe(0);
  expect(rowContextMenuUserIds).toEqual([rosterUser.userId]);
});

test("org manager roster import dialog submits the link draft with the names", () => {
  const drafts: string[] = [];
  const submitted: RosterProfileNames[] = [];
  const view = renderDirectoryView({
    canImportRosterUser: true,
    importRosterUser: (names) => {
      submitted.push(names);
    },
    importUserIdDraft: "user-2",
    isImportUserDialogOpen: true,
    setImportUserIdDraft: (userId) => drafts.push(userId),
  });

  const dialog = view.getByRole("dialog", {
    name: ORG_MANAGER_LABELS.importUserAction,
  });
  expect(dialog.textContent).toContain(ORG_MANAGER_LABELS.importUserNamesNote);
  fireEvent.change(view.getByLabelText("Identity link"), {
    target: { value: "user-3" },
  });
  const submit = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.importUserSubmitAction,
  });
  expect(submit.hasAttribute("disabled")).toBe(true);

  fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.firstName), {
    target: { value: "Ada" },
  });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.lastName), {
    target: { value: "Lovelace" },
  });
  fireEvent.click(submit);

  expect(drafts).toEqual(["user-3"]);
  expect(submitted).toEqual([{ firstName: "Ada", lastName: "Lovelace" }]);
});

test("org manager roster import dialog covers the whole panel while adding", () => {
  const view = renderDirectoryView({
    canImportRosterUser: true,
    importUserIdDraft: "user-2",
    isImportUserDialogOpen: true,
    mutating: true,
  });

  const dialog = view.getByRole("dialog", {
    name: ORG_MANAGER_LABELS.importUserAction,
  });
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  const busy = within(dialog).getByRole("status");
  expect(busy.className).toBe("mini-app-modal-busy");
  expect(busy.textContent).toBe(ORG_MANAGER_LABELS.importUserBusy);
  expect(dialog.lastElementChild).toBe(busy);
  expect(dialog.querySelector(".mini-app-button-spinner")).toBeNull();
  for (const label of [
    "Identity link",
    ORG_MANAGER_LABELS.firstName,
    ORG_MANAGER_LABELS.lastName,
  ]) {
    expect(view.getByLabelText(label).hasAttribute("disabled")).toBe(true);
  }
});

test("org manager roster import dialog keeps the names after a failed add", () => {
  const props = {
    canImportRosterUser: true,
    importUserIdDraft: "user-2",
    isImportUserDialogOpen: true,
  };
  const view = renderDirectoryView(props);
  fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.firstName), {
    target: { value: "Ada" },
  });
  fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.lastName), {
    target: { value: "Lovelace" },
  });

  view.rerender(
    <DirectoryView
      {...directoryViewDefaults()}
      {...props}
      error={ORG_MANAGER_LABELS.failedCreateProfileDocument}
    />,
  );

  expect(
    view.getByText(ORG_MANAGER_LABELS.failedCreateProfileDocument),
  ).toBeTruthy();
  const firstName = view.getByLabelText(ORG_MANAGER_LABELS.firstName);
  const lastName = view.getByLabelText(ORG_MANAGER_LABELS.lastName);
  expect(firstName instanceof HTMLInputElement && firstName.value).toBe("Ada");
  expect(lastName instanceof HTMLInputElement && lastName.value).toBe(
    "Lovelace",
  );
});

function compactRosterUserId(): string {
  return `${rosterUser.userId.slice(0, 10)}...${rosterUser.userId.slice(-6)}`;
}
