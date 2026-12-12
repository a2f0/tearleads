import { afterEach, expect, test } from "bun:test";
import {
  type ContainerItemRow,
  type ContainerItemSort,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent } from "@testing-library/react";
import {
  archiveRow,
  noteRow,
  renderContainerItemTable,
} from "../../../../../test/helpers/explorer/containerItemTableFixtures";
import { EXPLORER_LABELS } from "../../labels";
import { getNextExplorerItemSort } from "./ExplorerContainerDetail";
import type { ExplorerItemColumnId } from "./explorerItemColumnIds";

const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.window ?? {},
  "matchMedia",
);

afterEach(() => {
  cleanup();
  if (typeof window === "undefined") {
    return;
  }

  document.documentElement.removeAttribute("data-navigation-mode");

  if (originalMatchMediaDescriptor) {
    Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor);
    return;
  }

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: undefined,
  });
});

// The kebab rides every layout; the routed mode only sizes the touch button and
// the tier only trims columns.
function mockRoutedLayoutActive() {
  document.documentElement.setAttribute("data-navigation-mode", "routed");
}

function mockRoutedLayoutTier(tier: "mobile" | "tablet") {
  if (typeof window === "undefined") {
    throw new Error("Expected a DOM window.");
  }

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      addEventListener: () => undefined,
      addListener: () => undefined,
      dispatchEvent: () => false,
      matches: tier === "tablet",
      media: query,
      onchange: null,
      removeEventListener: () => undefined,
      removeListener: () => undefined,
    }),
  });
}

const trashRow: ContainerItemRow = {
  createdAt: null,
  icon: "theme:trash",
  id: "trash-container",
  itemKind: "container",
  name: "Trash",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

const currentSelfContactRow: ContainerItemRow = {
  avatar: null,
  containerId: "contacts-container",
  createdAt: null,
  documentId: "current-self-contact-doc",
  documentKind: "contact",
  itemKind: "document",
  localId: "recovered-current-self-contact",
  name: "current-user-id",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

const ownerSelfContactRow: ContainerItemRow = {
  avatar: null,
  containerId: "shared-contacts-container",
  createdAt: null,
  documentId: "owner-self-contact-doc",
  documentKind: "contact",
  itemKind: "document",
  localId: "self_contact_v1_owner-fingerprint",
  name: "owner-user-id",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

const namedCurrentSelfContactRow: ContainerItemRow = {
  avatar: null,
  containerId: "contacts-container",
  createdAt: null,
  documentId: "named-current-self-contact-doc",
  documentKind: "contact",
  itemKind: "document",
  localId: "current-user-id",
  name: "Local Admin",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

test("container item sort toggles the active column and initializes new columns", () => {
  expect(
    getNextExplorerItemSort({ direction: "asc", key: "name" }, "name"),
  ).toEqual({
    direction: "desc",
    key: "name",
  });

  expect(
    getNextExplorerItemSort({ direction: "desc", key: "modified" }, "name"),
  ).toEqual({
    direction: "asc",
    key: "name",
  });

  expect(
    getNextExplorerItemSort({ direction: "desc", key: "name" }, "type"),
  ).toEqual({
    direction: "asc",
    key: "type",
  });

  expect(
    getNextExplorerItemSort({ direction: "asc", key: "name" }, "modified"),
  ).toEqual({
    direction: "desc",
    key: "modified",
  });
});

test("container item table sorts from the name header", () => {
  const sortKeys: Array<ContainerItemSort["key"]> = [];
  const view = renderContainerItemTable({
    onSort: (key) => {
      sortKeys.push(key);
    },
    sort: { direction: "asc", key: "name" },
  });
  const nameSortButton = view.getByRole("button", {
    name: EXPLORER_LABELS.itemNameColumn,
  });

  fireEvent.click(nameSortButton);

  expect(sortKeys).toEqual(["name"]);
  expect(nameSortButton.closest("th")?.getAttribute("aria-sort")).toBe(
    "ascending",
  );
});

test("container item table opens the selected container context menu from blank space", () => {
  const containerIds: string[] = [];
  const view = renderContainerItemTable({
    onBlankContextMenu: (event, containerId) => {
      event.preventDefault();
      containerIds.push(containerId);
    },
  });
  const tableFrame = view.container.querySelector(".explorer-item-table-wrap");
  if (!tableFrame) {
    throw new Error("Expected explorer item table frame.");
  }

  const defaultAllowed = fireEvent.contextMenu(tableFrame);

  expect(defaultAllowed).toBe(false);
  expect(containerIds).toEqual(["root-container"]);
});

test("container item table places the columns menu in the last header", () => {
  const view = renderContainerItemTable({
    hiddenColumns: new Set<ExplorerItemColumnId>(["sync"]),
  });
  const headerCells = Array.from(view.container.querySelectorAll("thead th"));
  const columnsButton = view.getByRole("button", {
    name: EXPLORER_LABELS.columnsMenuButton,
  });

  expect(headerCells.at(-1)?.contains(columnsButton)).toBe(true);
});

test("container item table opens the context menu from the empty row", () => {
  const containerIds: string[] = [];
  const view = renderContainerItemTable({
    onBlankContextMenu: (_event, containerId) => {
      containerIds.push(containerId);
    },
  });
  const emptyCell = view.container.querySelector(".mini-app-table-empty");
  if (!emptyCell) {
    throw new Error("Expected explorer item table empty row.");
  }

  fireEvent.contextMenu(emptyCell);

  expect(containerIds).toEqual(["root-container"]);
});

test("container item table opens the context menu from virtual spacers", () => {
  const containerIds: string[] = [];
  const view = renderContainerItemTable({
    onBlankContextMenu: (_event, containerId) => {
      containerIds.push(containerId);
    },
    rowOffset: 1,
    totalCount: 2,
  });
  const spacerRow = view.container.querySelector(
    ".mini-app-virtual-table-spacer-row",
  );
  if (!spacerRow) {
    throw new Error("Expected explorer item table virtual spacer.");
  }

  fireEvent.contextMenu(spacerRow);

  expect(containerIds).toEqual(["root-container"]);
});

test("container item table does not open the blank context menu from item rows", () => {
  const containerIds: string[] = [];
  const view = renderContainerItemTable({
    onBlankContextMenu: (_event, containerId) => {
      containerIds.push(containerId);
    },
    rows: [archiveRow],
    totalCount: 1,
  });
  const itemRow = view.container.querySelector(".explorer-item-table-row");
  if (!itemRow) {
    throw new Error("Expected explorer item table row.");
  }

  fireEvent.contextMenu(itemRow);

  expect(containerIds).toEqual([]);
});

test("container item table opens the per-item context menu from an item row", () => {
  const rows: ContainerItemRow[] = [];
  const view = renderContainerItemTable({
    onItemContextMenu: (_event, row) => {
      rows.push(row);
    },
    rows: [archiveRow],
    totalCount: 1,
  });
  const itemRow = view.container.querySelector(".explorer-item-table-row");
  if (!itemRow) {
    throw new Error("Expected explorer item table row.");
  }

  fireEvent.contextMenu(itemRow);

  expect(rows).toEqual([archiveRow]);
});

test("tablet container item table shows the actions kebab on the wide layout", () => {
  mockRoutedLayoutTier("tablet");
  mockRoutedLayoutActive();
  const rows: ContainerItemRow[] = [];
  const view = renderContainerItemTable({
    onItemContextMenu: (event, row) => {
      event.preventDefault();
      event.stopPropagation();
      rows.push(row);
    },
    rows: [archiveRow],
    totalCount: 1,
  });
  // The wide layout keeps its extra columns AND gains the kebab.
  expect(
    view.queryByRole("columnheader", { name: EXPLORER_LABELS.itemSyncColumn }),
  ).not.toBeNull();
  const actionsButton = view.getByRole("button", {
    name: `${EXPLORER_LABELS.itemActionsButtonPrefix} ${archiveRow.name}`,
  });

  fireEvent.click(actionsButton);

  expect(rows).toEqual([archiveRow]);
});

test("tablet container item table keeps the columns menu on the trailing actions header", () => {
  mockRoutedLayoutTier("tablet");
  mockRoutedLayoutActive();
  const view = renderContainerItemTable({
    rows: [archiveRow],
    totalCount: 1,
  });
  const lastHeaderCell = Array.from(
    view.container.querySelectorAll("thead th"),
  ).at(-1);
  const columnsButton = view.getByRole("button", {
    name: EXPLORER_LABELS.columnsMenuButton,
  });

  // The kebab column is the table's trailing edge here, so the trigger rides
  // in its header instead of sitting one narrow column in from the edge.
  expect(
    lastHeaderCell?.classList.contains("mini-app-row-actions-column"),
  ).toBe(true);
  expect(lastHeaderCell?.contains(columnsButton)).toBe(true);
});

test("desktop container item table shows the actions kebab too", () => {
  // No routed mode stamped: the windowed layout still gets the kebab, so the
  // row's actions are discoverable there rather than reachable by right-click
  // alone.
  const rows: ContainerItemRow[] = [];
  const view = renderContainerItemTable({
    onItemContextMenu: (event, row) => {
      event.preventDefault();
      event.stopPropagation();
      rows.push(row);
    },
    rows: [archiveRow],
    totalCount: 1,
  });

  fireEvent.click(
    view.getByRole("button", {
      name: `${EXPLORER_LABELS.itemActionsButtonPrefix} ${archiveRow.name}`,
    }),
  );

  expect(rows).toEqual([archiveRow]);
});

test("container item table highlights the row matching the open context menu", () => {
  const view = renderContainerItemTable({
    contextTarget: { containerId: "archive-container", kind: "container" },
    rows: [archiveRow, noteRow],
    totalCount: 2,
  });
  const selectedRows = view.container.querySelectorAll(
    ".mini-app-table-row--selected",
  );

  expect(selectedRows.length).toBe(1);
  expect(selectedRows[0]?.textContent).toContain("Archive");
});

test("container item table highlights the document row matching the context menu", () => {
  const view = renderContainerItemTable({
    contextTarget: {
      containerId: "root-container",
      kind: "document",
      localId: "note-local",
    },
    rows: [archiveRow, noteRow],
    totalCount: 2,
  });
  const selectedRows = view.container.querySelectorAll(
    ".mini-app-table-row--selected",
  );

  expect(selectedRows.length).toBe(1);
  expect(selectedRows[0]?.textContent).toContain("Note");
});

test("container item table highlights no row when the context menu is closed", () => {
  const view = renderContainerItemTable({
    contextTarget: null,
    rows: [archiveRow, noteRow],
    totalCount: 2,
  });

  expect(
    view.container.querySelectorAll(".mini-app-table-row--selected").length,
  ).toBe(0);
});

test("container item table labels only the current self contact as You", () => {
  const view = renderContainerItemTable({
    currentSigningFingerprint: "current-fingerprint",
    currentSelfContactLocalId: currentSelfContactRow.localId,
    currentUserId: "current-user-id",
    rows: [
      currentSelfContactRow,
      namedCurrentSelfContactRow,
      ownerSelfContactRow,
    ],
    totalCount: 3,
  });

  expect(view.getByRole("button", { name: "You" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Local Admin" })).toBeTruthy();
  expect(view.getByRole("button", { name: "owner-user-id" })).toBeTruthy();
});

test("container item table uses contact avatars and their shared placeholder", () => {
  const view = renderContainerItemTable({
    avatarUrlByLocalId: {
      [namedCurrentSelfContactRow.localId]: "blob:avatar",
    },
    rows: [namedCurrentSelfContactRow, ownerSelfContactRow],
    totalCount: 2,
  });
  const withAvatar = view.getByRole("button", { name: "Local Admin" });
  const withoutAvatar = view.getByRole("button", { name: "owner-user-id" });

  expect(
    withAvatar.querySelector(".document-avatar-image")?.getAttribute("src"),
  ).toBe("blob:avatar");
  expect(withAvatar.querySelector(".explorer-item-icon")).toBeNull();
  expect(withoutAvatar.querySelector(".document-avatar")).not.toBeNull();
  expect(withoutAvatar.querySelector(".document-avatar-image")).toBeNull();
  expect(
    withoutAvatar.querySelector(".document-avatar-fallback"),
  ).not.toBeNull();
  expect(withoutAvatar.querySelector(".explorer-item-icon")).toBeNull();
});

test("container item table lists every avatar kind by its avatar and other documents by their glyph", () => {
  const toolRow = {
    ...noteRow,
    documentKind: "tool",
    localId: "tool-local",
    name: "Drill",
  };
  const applianceRow = {
    ...noteRow,
    documentKind: "appliance",
    localId: "appliance-local",
    name: "Washer",
  };
  const view = renderContainerItemTable({
    avatarUrlByLocalId: { [toolRow.localId]: "blob:drill" },
    rows: [toolRow, applianceRow, noteRow],
    totalCount: 3,
  });
  const tool = view.getByRole("button", { name: "Drill" });
  const appliance = view.getByRole("button", { name: "Washer" });
  const note = view.getByRole("button", { name: "Note" });

  expect(
    tool.querySelector(".document-avatar-image")?.getAttribute("src"),
  ).toBe("blob:drill");
  expect(appliance.querySelector(".document-avatar-fallback")).not.toBeNull();
  expect(appliance.querySelector(".explorer-item-icon")).toBeNull();
  expect(note.querySelector(".document-avatar")).toBeNull();
  expect(note.querySelector(".explorer-item-icon")).not.toBeNull();
});

test("container item table renders configured container icons", () => {
  const view = renderContainerItemTable({
    rows: [archiveRow, trashRow],
    totalCount: 2,
  });
  const archiveIcon = view
    .getByRole("button", { name: "Archive" })
    .querySelector(".explorer-item-icon");
  const trashIcon = view
    .getByRole("button", { name: "Trash" })
    .querySelector(".explorer-item-icon");

  expect(archiveIcon?.getAttribute("data-icon")).toBe("folder");
  expect(trashIcon?.getAttribute("data-container-icon")).toBe("theme:trash");
  expect(trashIcon?.getAttribute("data-icon")).toBe("theme:trash");
});

test("container item table navigates when an item row is clicked", () => {
  const selectedIds: Array<string | null> = [];
  const view = renderContainerItemTable({
    rows: [archiveRow],
    setSelectedId: (id) => {
      selectedIds.push(id);
    },
    totalCount: 1,
  });
  // The whole row is the navigable target: it exposes a button role named after
  // the item so callers (and end-to-end tests) can find and activate it.
  const itemRow = view.getByRole("button", { name: archiveRow.name });

  fireEvent.click(itemRow);

  expect(selectedIds).toEqual(["archive-container"]);
});
