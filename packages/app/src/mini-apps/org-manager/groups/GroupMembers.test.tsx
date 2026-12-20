import { afterEach, expect, test } from "bun:test";
import { ROUTED_TABLET_QUERY } from "@tearleads/windowing";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { compactFingerprint } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { GroupMembers } from "./GroupMembers";

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-navigation-mode");
  globalThis.localStorage.clear();
  window.matchMedia = originalMatchMedia;
});

function usePhoneLayout() {
  window.matchMedia = ((query: string) => ({
    addEventListener: () => undefined,
    addListener: () => undefined,
    dispatchEvent: () => true,
    matches: query !== ROUTED_TABLET_QUERY,
    media: query,
    onchange: null,
    removeEventListener: () => undefined,
    removeListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  document.documentElement.setAttribute("data-navigation-mode", "routed");
}

test("group members use roster display names before user ids", () => {
  const namedUserId = "550e8400-e29b-41d4-a716-446655440000";
  const unnamedUserId = "550e8400-e29b-41d4-a716-446655440002";
  const view = render(
    <GroupMembers
      canMutateGroup={false}
      members={[
        { role: "member", userId: namedUserId },
        { role: "admin", userId: unnamedUserId },
        { role: "member", userId: "user-1" },
      ]}
      mutating={false}
      openRosterUser={() => undefined}
      profileDisplayNamesByUserId={new Map([[namedUserId, "Countess"]])}
      protectedUserId={null}
      protectSelf={false}
      removeMember={() => undefined}
      removingUserId={null}
      userId="user-1"
    />,
  );

  expect(view.getByText("Countess").getAttribute("title")).toBe(namedUserId);
  expect(
    view.getByText(compactFingerprint(unnamedUserId)).getAttribute("title"),
  ).toBe(unnamedUserId);
  expect(view.getByText(ORG_MANAGER_LABELS.self).getAttribute("title")).toBe(
    "user-1",
  );
});

const menuProps: ComponentProps<typeof GroupMembers> = {
  canMutateGroup: true,
  members: [
    { role: "admin", userId: "owner" },
    { role: "member", userId: "peer" },
  ],
  mutating: false,
  openRosterUser: () => undefined,
  profileDisplayNamesByUserId: new Map(),
  protectedUserId: null,
  protectSelf: false,
  removeMember: () => undefined,
  removingUserId: null,
  userId: "owner",
};

function removeItem(): HTMLElement | null {
  return screen.queryByRole("button", { name: ORG_MANAGER_LABELS.remove });
}

function memberRow(userId: string): HTMLElement {
  const row = screen.getByTitle(userId).closest(".org-manager-member-row");
  if (!(row instanceof HTMLElement)) {
    throw new Error(`Expected the member row for ${userId}.`);
  }
  return row;
}

test("the founder can be removed from Members, and the last admin not from Admins", () => {
  const canRemoveOwner = () => {
    fireEvent.contextMenu(memberRow("owner"));
    const item = screen.getByRole("button", {
      name: ORG_MANAGER_LABELS.remove,
    });
    return !item.hasAttribute("disabled");
  };
  const builtIn = { ...menuProps, protectSelf: true, userId: "peer" };
  // Members: everybody but the founder is a plain member.
  const view = render(<GroupMembers {...builtIn} />);
  expect(canRemoveOwner()).toBe(true);
  // Admins: everybody is an admin.
  const admins = menuProps.members.map((member) => ({
    ...member,
    role: "admin" as const,
  }));
  view.rerender(<GroupMembers {...builtIn} members={admins} />);
  expect(canRemoveOwner()).toBe(true);
  const lastAdmin = admins.slice(0, 1);
  view.rerender(<GroupMembers {...builtIn} members={lastAdmin} />);
  expect(canRemoveOwner()).toBe(false);
  // A custom group may become empty.
  view.rerender(
    <GroupMembers {...builtIn} members={lastAdmin} protectSelf={false} />,
  );
  expect(canRemoveOwner()).toBe(true);
});

test("a right-click anywhere on a member row opens its menu", () => {
  const removedUserIds: string[] = [];
  render(
    <GroupMembers
      {...menuProps}
      removeMember={(removedUserId) => removedUserIds.push(removedUserId)}
    />,
  );

  // The row itself, not the name button inside it.
  fireEvent.contextMenu(memberRow("peer"), { clientX: 10, clientY: 20 });
  const item = removeItem();
  expect(item).not.toBeNull();
  if (item) {
    fireEvent.click(item);
  }

  expect(removedUserIds).toEqual(["peer"]);
});

test("a member menu closed by lost authority stays closed when it returns", () => {
  const view = render(<GroupMembers {...menuProps} />);
  fireEvent.contextMenu(memberRow("peer"));
  expect(removeItem()).not.toBeNull();

  view.rerender(<GroupMembers {...menuProps} canMutateGroup={false} />);
  expect(removeItem()).toBeNull();
  view.rerender(<GroupMembers {...menuProps} />);
  expect(removeItem()).toBeNull();
});

function membersTable(): HTMLElement {
  return screen.getByRole("table", { name: ORG_MANAGER_LABELS.members });
}

function headerTexts(table: HTMLElement): Array<string | null> {
  return Array.from(table.querySelectorAll("thead th"), (th) => th.textContent);
}

function resizeHandleLabels(table: HTMLElement): Array<string | null> {
  return within(table)
    .queryAllByRole("separator")
    .map((handle) => handle.getAttribute("aria-label"));
}

test("group members show a table with a column menu and resizable columns", () => {
  render(<GroupMembers {...menuProps} />);
  const table = membersTable();

  expect(headerTexts(table)).toEqual([
    ORG_MANAGER_LABELS.user,
    ORG_MANAGER_LABELS.role,
    ORG_MANAGER_LABELS.status,
    ORG_MANAGER_LABELS.rowActionsColumn,
  ]);
  // The kebab column is the trailing edge, so the gear rides in its header.
  const columnsButton = within(table).getByRole("button", {
    name: ORG_MANAGER_LABELS.columns,
  });
  expect(
    table
      .querySelector("thead th.mini-app-row-actions-column")
      ?.contains(columnsButton),
  ).toBe(true);
  expect(resizeHandleLabels(table)).toEqual([
    "Resize User and Role columns",
    "Resize Role and Status columns",
  ]);

  fireEvent.click(columnsButton);
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: `${ORG_MANAGER_LABELS.role} ${ORG_MANAGER_LABELS.columnsMenuStateOn}`,
    }),
  );

  expect(headerTexts(membersTable())).toEqual([
    ORG_MANAGER_LABELS.user,
    ORG_MANAGER_LABELS.status,
    ORG_MANAGER_LABELS.rowActionsColumn,
  ]);
  expect(resizeHandleLabels(membersTable())).toEqual([
    "Resize User and Status columns",
  ]);
});

test("group members keep the column widths their reader chose", () => {
  globalThis.localStorage.setItem(
    "tearleads.org-manager.group-members:column-widths",
    JSON.stringify({ role: 150 }),
  );
  render(<GroupMembers {...menuProps} />);

  const roleColumn = membersTable().querySelectorAll("colgroup col").item(1);
  expect(roleColumn instanceof HTMLElement && roleColumn.style.width).toBe(
    "150px",
  );
});

test("a read-only member table keeps its gear on the last data column", () => {
  render(<GroupMembers {...menuProps} canMutateGroup={false} />);
  const table = membersTable();
  const lastHeader = Array.from(table.querySelectorAll("thead th")).at(-1);

  expect(table.querySelector(".mini-app-row-actions-column")).toBeNull();
  expect(
    lastHeader?.contains(
      within(table).getByRole("button", { name: ORG_MANAGER_LABELS.columns }),
    ),
  ).toBe(true);
  expect(
    within(table).queryAllByRole("button", { name: /^Actions for /u }),
  ).toHaveLength(0);
});

test("a click or Enter on a member row opens the user, but its kebab does not", () => {
  const openedUserIds: string[] = [];
  render(
    <GroupMembers
      {...menuProps}
      openRosterUser={(openedUserId) => openedUserIds.push(openedUserId)}
    />,
  );

  fireEvent.click(memberRow("peer"));
  const ownerRow = memberRow("owner");
  ownerRow.focus();
  fireEvent.keyDown(ownerRow, { key: "Enter" });
  fireEvent.click(
    within(memberRow("peer")).getByRole("button", { name: /^Actions for /u }),
  );

  expect(openedUserIds).toEqual(["peer", "owner"]);
  expect(removeItem()).not.toBeNull();
});

test("member rows fold onto two lines on phones and keep removal progress", () => {
  usePhoneLayout();
  render(
    <GroupMembers
      {...menuProps}
      protectedUserId="owner"
      removingUserId="peer"
    />,
  );
  const table = membersTable();
  const lineTexts = (scope: Element) =>
    Array.from(scope.querySelectorAll(".mini-app-compact-table-line"), (line) =>
      Array.from(
        line.querySelectorAll(".mini-app-compact-table-field"),
        (field) => field.textContent,
      ),
    );

  const header = table.querySelector("thead");
  if (!header) {
    throw new Error("Expected the member table header.");
  }
  expect(lineTexts(header)).toEqual([
    [ORG_MANAGER_LABELS.user],
    [ORG_MANAGER_LABELS.role, ORG_MANAGER_LABELS.status],
  ]);
  expect(lineTexts(memberRow("owner"))).toEqual([
    [`${ORG_MANAGER_LABELS.user}: ${ORG_MANAGER_LABELS.self}`],
    [
      `${ORG_MANAGER_LABELS.role}: admin`,
      `${ORG_MANAGER_LABELS.status}: ${ORG_MANAGER_LABELS.personalOrganizationOwner}`,
    ],
  ]);
  expect(
    within(memberRow("owner"))
      .getByTitle(ORG_MANAGER_LABELS.personalOrganizationOwnerProtection)
      .textContent?.endsWith(ORG_MANAGER_LABELS.personalOrganizationOwner),
  ).toBe(true);
  expect(lineTexts(memberRow("peer"))).toEqual([
    [`${ORG_MANAGER_LABELS.user}: ${compactFingerprint("peer")}`],
    [`${ORG_MANAGER_LABELS.role}: member`, ORG_MANAGER_LABELS.removingMember],
  ]);
  expect(within(memberRow("peer")).getByRole("status").textContent).toBe(
    ORG_MANAGER_LABELS.removingMember,
  );
  // A folded table has no column edges to drag, but keeps the gear and kebab.
  expect(resizeHandleLabels(table)).toEqual([]);
  expect(
    within(table).getByRole("button", { name: ORG_MANAGER_LABELS.columns }),
  ).toBeTruthy();
  expect(
    within(memberRow("peer")).getByRole("button", { name: /^Actions for /u }),
  ).toBeTruthy();
  expect(
    table
      .closest(".mini-app-table-frame")
      ?.classList.contains("mini-app-table-frame--two-line"),
  ).toBe(true);
});

test("a member menu closed by its member leaving stays closed on return", () => {
  const view = render(<GroupMembers {...menuProps} />);
  const withoutPeer = menuProps.members.filter(
    (member) => member.userId !== "peer",
  );

  for (const remaining of [withoutPeer, []]) {
    fireEvent.contextMenu(memberRow("peer"));
    expect(removeItem()).not.toBeNull();

    view.rerender(<GroupMembers {...menuProps} members={remaining} />);
    expect(removeItem()).toBeNull();
    view.rerender(<GroupMembers {...menuProps} />);
    expect(removeItem()).toBeNull();
  }
});
