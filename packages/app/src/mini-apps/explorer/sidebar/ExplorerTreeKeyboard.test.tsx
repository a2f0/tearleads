import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { FolderIcon, UsersIcon } from "../../../components/icons/themedIcons";
import { MiniAppSectionNavigation } from "../../../components/mini-app/MiniAppSectionNavigation";
import { SharedWithMeTable } from "../../shared-with-me/list/SharedWithMeTable";
import type {
  SharedOrganization,
  SharedWithMeRow,
} from "../../shared-with-me/model/sharedWithMeRows";
import { buildExplorerSidebarRows } from "./ExplorerSidebarRows";
import { ExplorerSidebarVirtualTree } from "./ExplorerSidebarRowViews";
import type { ExplorerTreeEntry } from "./explorerTreeModel";

afterEach(cleanup);

function makeNode(
  id: string,
  name: string,
  parentId: string | null = null,
  organizationId = "org-1",
): ContainerNode {
  return {
    id,
    kind: "container",
    name,
    organizationId,
    parentId,
    syncState: syncedContainerDocumentObjectSyncState,
  };
}

test("ExplorerSidebarVirtualTree skips section headings, supports ArrowLeft/ArrowRight tree nav, Enter select, and context menu shortcuts", () => {
  const root = makeNode("root", "Personal");
  const child = makeNode("child", "Projects", "root");
  const shared = makeNode("shared", "Partner Docs", null, "org-2");

  const entries: ReadonlyArray<ExplorerTreeEntry> = [
    { children: [{ children: [], node: child }], node: root },
    { children: [], node: shared },
  ];
  const rows = buildExplorerSidebarRows({
    collapsedIds: new Set<string>(),
    entries,
    organizationNamesById: new Map([["org-2", "Acme"]]),
    primaryOrganizationId: "org-1",
  });

  const selected: string[] = [];
  const toggled: string[] = [];
  const contextIds: string[] = [];

  const view = render(
    <ExplorerSidebarVirtualTree
      activeContainerId="root"
      allRows={rows}
      offset={0}
      onContextMenu={(event, id) => {
        event.preventDefault();
        contextIds.push(id);
      }}
      onSelectContainer={(id) => selected.push(id)}
      onToggleCollapsed={(id) => toggled.push(id)}
      rows={rows}
      selectedId="root"
      totalRows={rows.length}
    />,
  );

  const personal = view.getByRole("button", { name: "Personal" });
  const projects = view.getByRole("button", { name: "Projects" });
  const partner = view.getByRole("button", { name: "Partner Docs" });
  const collapseToggle = view.getByRole("button", {
    name: "Collapse container",
  });

  // Single roving Tab stop; collapse chevron is excluded from Tab.
  expect(personal.tabIndex).toBe(0);
  expect(projects.tabIndex).toBe(-1);
  expect(partner.tabIndex).toBe(-1);
  expect(collapseToggle.tabIndex).toBe(-1);

  personal.focus();
  // ArrowRight on expanded parent moves focus to its first child.
  fireEvent.keyDown(personal, { key: "ArrowRight" });
  expect(document.activeElement).toBe(projects);

  // ArrowDown from Projects skips the "Acme" section heading and lands on Partner Docs.
  fireEvent.keyDown(projects, { key: "ArrowDown" });
  expect(document.activeElement).toBe(partner);

  // ArrowLeft and ArrowRight on a leaf folder are consumed so neither falls
  // through to host-level Back/Forward navigation.
  fireEvent.keyDown(partner, { key: "Enter" });
  expect(fireEvent.keyDown(partner, { key: "ArrowRight" })).toBe(false);
  expect(fireEvent.keyDown(partner, { key: "ArrowLeft" })).toBe(false);
  fireEvent.keyDown(partner, { key: "F10", shiftKey: true });
  expect(selected).toEqual(["shared"]);
  expect(contextIds).toEqual(["shared"]);

  // ArrowUp skips section heading back to Projects; ArrowLeft jumps to parent Personal.
  fireEvent.keyDown(partner, { key: "ArrowUp" });
  expect(document.activeElement).toBe(projects);
  fireEvent.keyDown(projects, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(personal);

  // ArrowLeft on expanded Personal collapses it.
  fireEvent.keyDown(personal, { key: "ArrowLeft" });
  expect(toggled).toEqual(["root"]);
});

test("ExplorerSidebarVirtualTree expands a collapsed folder on ArrowRight", () => {
  const root = makeNode("root", "Personal");
  const child = makeNode("child", "Projects", "root");
  const rows = buildExplorerSidebarRows({
    collapsedIds: new Set(["root"]),
    entries: [{ children: [{ children: [], node: child }], node: root }],
    organizationNamesById: new Map(),
    primaryOrganizationId: "org-1",
  });
  const toggled: string[] = [];

  const view = render(
    <ExplorerSidebarVirtualTree
      activeContainerId="root"
      allRows={rows}
      offset={0}
      onContextMenu={() => {}}
      onSelectContainer={() => {}}
      onToggleCollapsed={(id) => toggled.push(id)}
      rows={rows}
      selectedId="root"
      totalRows={rows.length}
    />,
  );

  const personal = view.getByRole("button", { name: "Personal" });
  personal.focus();
  // ArrowLeft on a collapsed root folder is consumed so it does not trigger
  // host-level Back navigation.
  expect(fireEvent.keyDown(personal, { key: "ArrowLeft" })).toBe(false);
  expect(toggled).toEqual([]);
  fireEvent.keyDown(personal, { key: "ArrowRight" });
  expect(toggled).toEqual(["root"]);
});

test("MiniAppSectionNavigation supports roving arrow navigation and Enter selection", () => {
  const setView = mock((_view: string) => {});
  const view = render(
    <MiniAppSectionNavigation
      sections={[
        { icon: UsersIcon, label: "Directory", view: "directory" },
        { icon: FolderIcon, label: "Groups", view: "groups" },
      ]}
      selectedView="groups"
      setView={setView}
      variant="sidebar"
    />,
  );

  const directory = view.getByRole("button", { name: "Directory" });
  const groups = view.getByRole("button", { name: "Groups" });
  expect(directory.tabIndex).toBe(-1);
  expect(groups.tabIndex).toBe(0);

  groups.focus();
  fireEvent.keyDown(groups, { key: "ArrowUp" });
  expect(document.activeElement).toBe(directory);
  fireEvent.keyDown(directory, { key: "Enter" });
  expect(setView.mock.calls).toEqual([["directory"]]);
});

test("SharedWithMeTable navigates across both folder and organization rows and triggers context menus", () => {
  const acme: SharedOrganization = {
    canAskToLeave: true,
    leaveRequested: false,
    name: "Acme",
    organizationId: "acme",
    syncPaused: false,
  };
  const sharedRows: SharedWithMeRow[] = [
    {
      folder: {
        accessLevel: "write",
        id: "design",
        name: "Design",
        workspaceRoot: false,
      },
      key: "folder:design",
      kind: "folder",
      organization: acme,
    },
    { key: "organization:acme", kind: "organization", organization: acme },
  ];
  const openedFolders: string[] = [];
  const contextKeys: string[] = [];

  const view = render(
    <SharedWithMeTable
      changingOrganizationId={null}
      contextRowKey={null}
      onOpenFolder={(id) => openedFolders.push(id)}
      onRowContextMenu={(event, key) => {
        event.preventDefault();
        contextKeys.push(key);
      }}
      rows={sharedRows}
    />,
  );

  const tableRows = Array.from(
    view.container.querySelectorAll<HTMLTableRowElement>(
      "tbody tr.shared-with-me-row",
    ),
  );
  const [folderRow, orgRow] = tableRows;
  if (!folderRow || !orgRow) {
    throw new Error("Expected two Shared with Me rows.");
  }

  expect(folderRow.tabIndex).toBe(0);
  expect(orgRow.tabIndex).toBe(-1);

  folderRow.focus();
  fireEvent.keyDown(folderRow, { key: "Enter" });
  expect(openedFolders).toEqual(["design"]);

  fireEvent.keyDown(folderRow, { key: "ArrowDown" });
  expect(document.activeElement).toBe(orgRow);
  // Enter on an organization row does nothing, while Shift+F10 opens its menu.
  fireEvent.keyDown(orgRow, { key: "Enter" });
  expect(openedFolders).toEqual(["design"]);
  fireEvent.keyDown(orgRow, { key: "F10", shiftKey: true });
  expect(contextKeys).toEqual(["organization:acme"]);
});
