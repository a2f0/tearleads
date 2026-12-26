import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import {
  createDirectoryFixture,
  createRosterUserFixture,
  createTableLayoutController,
} from "../../../../test/helpers/org-manager/directoryFixtures";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import { compactFingerprint } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { DirectoryTable } from "./DirectoryTable";

const layout = createTableLayoutController();

afterEach(() => {
  cleanup();
  layout.restore();
});

const rosterUser = createRosterUserFixture();
const directory = createDirectoryFixture({ users: [rosterUser] });
const rowActionsLabel = `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${compactFingerprint(rosterUser.userId)}`;

function renderTableWithMenu(
  overrides: Partial<ComponentProps<typeof DirectoryTable>> = {},
) {
  return render(
    <DirectoryTable
      directory={directory}
      pending={false}
      openRosterUserContextMenu={() => undefined}
      selectedUserId={null}
      selectUser={() => undefined}
      {...overrides}
    />,
  );
}

function getDirectoryTable(view: ReturnType<typeof render>): HTMLElement {
  return view.getByRole("table", { name: ORG_MANAGER_LABELS.directory });
}

function expectFoldedLayout(table: HTMLElement, folded: boolean): void {
  const lines = table.querySelector(".mini-app-compact-table-lines");
  if (folded) {
    expect(lines).not.toBeNull();
  } else {
    expect(lines).toBeNull();
  }
  const frame = table.parentElement;
  expect(frame?.classList.contains("mini-app-table-frame--two-line")).toBe(
    folded,
  );
  expect(frame?.style.getPropertyValue("--mini-app-virtual-row-height")).toBe(
    folded ? "56px" : "36px",
  );
}

test("org manager directory table renders two-line rows on phones", () => {
  layout.mockRoutedLayout();
  const view = renderTableWithMenu();
  const table = getDirectoryTable(view);
  const headerLines = Array.from(
    table.querySelectorAll("thead .mini-app-compact-table-line"),
  );
  const bodyLines = Array.from(
    table.querySelectorAll("tbody .mini-app-compact-table-line"),
  );

  expect(headerLines).toHaveLength(2);
  expect(bodyLines).toHaveLength(2);
  expect(
    headerLines.map((line) =>
      Array.from(
        line.querySelectorAll(".mini-app-compact-table-field"),
        (field) => field.textContent,
      ),
    ),
  ).toEqual([
    [ORG_MANAGER_LABELS.user],
    [ORG_MANAGER_LABELS.status, ORG_MANAGER_LABELS.joined],
  ]);
  expect(
    bodyLines.map((line) =>
      Array.from(
        line.querySelectorAll(".mini-app-compact-table-field"),
        (field) => field.textContent,
      ),
    ),
  ).toEqual([
    [`${ORG_MANAGER_LABELS.user}: ${compactFingerprint(rosterUser.userId)}`],
    [
      `${ORG_MANAGER_LABELS.status}: ${ORG_MANAGER_LABELS.active}`,
      `${ORG_MANAGER_LABELS.joined}: ${formatMiniAppDate(rosterUser.joinedAt)}`,
    ],
  ]);

  const columnsButton = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.columns,
  });
  const actionsButton = view.getByRole("button", { name: rowActionsLabel });
  expect(table.querySelector("thead")?.contains(columnsButton)).toBe(true);
  expect(table.querySelector("tbody")?.contains(actionsButton)).toBe(true);
  expectFoldedLayout(table, true);
});

test("org manager directory table stays single-line in narrow windowed mode", () => {
  layout.mockRoutedLayout();
  document.documentElement.setAttribute("data-navigation-mode", "windowed");
  const view = renderTableWithMenu();
  const table = getDirectoryTable(view);

  // Three data cells plus the row actions cell.
  expect(
    table.querySelectorAll(
      "tbody .mini-app-table-row:not(.mini-app-virtual-table-spacer-row) td",
    ),
  ).toHaveLength(4);
  expectFoldedLayout(table, false);
});

test("org manager directory table folds when its own frame is narrow", () => {
  // A desktop window squeezed narrow, or a table beside a dragged-open sidebar:
  // the viewport is wide and windowed, but the table's frame is not.
  document.documentElement.setAttribute("data-navigation-mode", "windowed");
  layout.mockFrameWidth(320);
  const view = renderTableWithMenu();

  expectFoldedLayout(getDirectoryTable(view), true);
  // The columns menu survives the fold on a pane-driven table — unlike a phone,
  // a desktop user can still reach it.
  expect(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.columns }),
  ).toBeTruthy();
});

test("org manager directory table stays single-line in a wide frame", () => {
  document.documentElement.setAttribute("data-navigation-mode", "windowed");
  layout.mockFrameWidth(900);
  const view = renderTableWithMenu();

  expectFoldedLayout(getDirectoryTable(view), false);
});

test("org manager directory table stays single-line on routed tablets", () => {
  layout.mockRoutedLayout(true);
  const view = renderTableWithMenu();

  expectFoldedLayout(getDirectoryTable(view), false);
});

test("org manager directory table has no kebab without a row context menu", () => {
  const view = render(
    <DirectoryTable
      directory={directory}
      pending={false}
      selectedUserId={null}
      selectUser={() => undefined}
    />,
  );

  expect(view.queryByRole("button", { name: rowActionsLabel })).toBeNull();
});

for (const mode of ["windowed", "routed"] as const) {
  test(`org manager directory table opens the row context menu from the kebab (${mode})`, () => {
    document.documentElement.setAttribute("data-navigation-mode", mode);
    const contextMenuUserIds: string[] = [];
    const view = renderTableWithMenu({
      openRosterUserContextMenu: (event, userId) => {
        event.preventDefault();
        contextMenuUserIds.push(userId);
      },
    });
    const table = getDirectoryTable(view);

    expect(
      table.querySelector("thead th.mini-app-row-actions-column"),
    ).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: rowActionsLabel }));

    expect(contextMenuUserIds).toEqual([rosterUser.userId]);
  });
}

test("org manager directory columns menu rides the touch actions header", () => {
  document.documentElement.setAttribute("data-navigation-mode", "routed");
  const view = renderTableWithMenu();
  const lastHeaderCell = Array.from(
    view.container.querySelectorAll("thead th"),
  ).at(-1);
  const columnsButton = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.columns,
  });

  // The kebab column is the table's trailing edge here, so the trigger rides
  // in its header instead of sitting one narrow column in from the edge.
  expect(
    lastHeaderCell?.classList.contains("mini-app-row-actions-column"),
  ).toBe(true);
  expect(lastHeaderCell?.contains(columnsButton)).toBe(true);
});

test("org manager directory kebab keeps keyboard activation off the row", () => {
  // Enter/Space on the focused kebab must not bubble to the row's onKeyDown and
  // navigate into the user detail instead of opening the kebab menu.
  document.documentElement.setAttribute("data-navigation-mode", "routed");
  const selectedUserIds: string[] = [];
  const view = renderTableWithMenu({
    selectUser: (userId) => selectedUserIds.push(userId),
  });
  const actionsButton = view.getByRole("button", { name: rowActionsLabel });

  fireEvent.keyDown(actionsButton, { key: "Enter" });
  fireEvent.keyDown(actionsButton, { key: " " });

  expect(selectedUserIds).toEqual([]);
});

test("an unfetched roster covers the panel with a syncing status rather than unavailable", () => {
  // Before the first directory pass settles there is no projection to show.
  // Reporting that as "unavailable" told the user the roster was missing when
  // it had simply not been fetched yet.
  const view = render(<DirectoryTable directory={null} pending={true} />);

  expect(view.getByRole("status").textContent).toBe(
    ORG_MANAGER_LABELS.syncingDirectory,
  );
  expect(view.queryByText(ORG_MANAGER_LABELS.directoryUnavailable)).toBeNull();
});

test("a settled empty roster reports itself as unavailable", () => {
  const view = render(<DirectoryTable directory={null} pending={false} />);

  expect(view.getByText(ORG_MANAGER_LABELS.directoryUnavailable)).toBeTruthy();
});

test("somebody who was disabled is shown as that", () => {
  const view = render(
    <DirectoryTable
      directory={{
        ...directory,
        users: [{ ...rosterUser, status: "disabled" }],
      }}
      pending={false}
      selectedUserId={null}
      selectUser={() => undefined}
    />,
  );
  expect(view.getByText(ORG_MANAGER_LABELS.disabled)).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.active)).toBeNull();
});

test("an active roster user without an assigned seat is marked as unable to sync", () => {
  const view = render(
    <DirectoryTable
      directory={directory}
      pending={false}
      syncSeatUserIds={new Set()}
    />,
  );

  expect(view.getByText(ORG_MANAGER_LABELS.syncSeatUnavailable)).toBeTruthy();
});

test("directory rows stay interactive when only a row context menu is wired", () => {
  const contextMenuUserIds: string[] = [];
  const view = render(
    <DirectoryTable
      directory={directory}
      openRosterUserContextMenu={(event, userId) => {
        event.preventDefault();
        contextMenuUserIds.push(userId);
      }}
      pending={false}
      selectedUserId={null}
    />,
  );

  const row = view.container.querySelector<HTMLTableRowElement>(
    "tbody tr.mini-app-table-row",
  );
  expect(row?.classList.contains("mini-app-table-row--interactive")).toBe(true);
  if (!row) {
    throw new Error("Expected a roster table row.");
  }
  row.focus();
  fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  expect(contextMenuUserIds).toEqual([rosterUser.userId]);
});
