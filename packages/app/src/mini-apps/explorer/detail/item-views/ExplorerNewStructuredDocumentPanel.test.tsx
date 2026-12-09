import { afterEach, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  ExplorerInfoContainerRow,
  getGoToContainerAction,
} from "../document/ExplorerInfoContainerRow";
import { ExplorerNewStructuredDocumentPanel } from "../document/ExplorerNewStructuredDocumentPanel";
import {
  INITIAL_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "../explorerAutoFocusMachine";

afterEach(cleanup);

const rootNode: ContainerNode = {
  id: "root-container",
  kind: "container",
  name: "Root",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

test("ExplorerNewStructuredDocumentPanel focuses search on mount and supports filter ArrowDown, 2D tile arrows, Enter activation, and Escape clear", () => {
  const createdKinds: string[] = [];
  const view = render(
    <ExplorerNewStructuredDocumentPanel
      onCreateDocument={(kind) => createdKinds.push(kind)}
      selectedNode={rootNode}
    />,
  );

  const searchInput = view.getByRole("searchbox");
  expect(document.activeElement).toBe(searchInput);
  const tiles = view.container.querySelectorAll<HTMLButtonElement>(
    ".explorer-document-type-button",
  );
  const firstTile = tiles[0];
  const secondTile = tiles[1];
  if (!firstTile || !secondTile) {
    throw new Error("Expected at least two structured document type tiles.");
  }

  // Modified Alt+ArrowDown inside search input must NOT hijack focus.
  expect(
    fireEvent.keyDown(searchInput, { altKey: true, key: "ArrowDown" }),
  ).toBe(true);
  expect(document.activeElement).toBe(searchInput);

  // Plain ArrowDown moves focus from the search input into the first tile.
  expect(fireEvent.keyDown(searchInput, { key: "ArrowDown" })).toBe(false);
  expect(document.activeElement).toBe(firstTile);

  // ArrowRight navigates across tiles and Enter creates the highlighted kind.
  fireEvent.keyDown(firstTile, { key: "ArrowRight" });
  expect(document.activeElement).toBe(secondTile);
  fireEvent.keyDown(secondTile, { key: "Enter" });
  expect(createdKinds).toHaveLength(1);

  // Escape clears a non-empty filter query.
  fireEvent.change(searchInput, { target: { value: "note" } });
  expect((searchInput as HTMLInputElement).value).toBe("note");
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect((searchInput as HTMLInputElement).value).toBe("");
});

test("ExplorerNewStructuredDocumentPanel steps ArrowDown and ArrowUp by measured tile row columns", async () => {
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function mockRect() {
    if (this.hasAttribute("data-keyboard-item-index")) {
      const idx = Number(this.getAttribute("data-keyboard-item-index"));
      const row = Math.floor(idx / 2);
      return {
        bottom: row * 100 + 80,
        height: 80,
        left: (idx % 2) * 120,
        right: (idx % 2) * 120 + 100,
        toJSON: () => ({}),
        top: row * 100,
        width: 100,
        x: (idx % 2) * 120,
        y: row * 100,
      };
    }
    return originalRect.call(this);
  };

  try {
    const view = render(
      <ExplorerNewStructuredDocumentPanel
        onCreateDocument={() => {}}
        selectedNode={rootNode}
      />,
    );
    const tiles = view.container.querySelectorAll<HTMLButtonElement>(
      ".explorer-document-type-button",
    );
    const tile0 = tiles[0];
    const tile2 = tiles[2];
    if (!tile0 || !tile2) {
      throw new Error(
        "Expected at least three structured document type tiles.",
      );
    }

    tile0.focus();
    await waitFor(() => {
      fireEvent.keyDown(tile0, { key: "ArrowDown" });
      expect(document.activeElement).toBe(tile2);
    });
    fireEvent.keyDown(tile2, { key: "ArrowUp" });
    expect(document.activeElement).toBe(tile0);
    // ArrowUp again from the top tile row returns focus to the filter box.
    expect(fireEvent.keyDown(tile0, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(view.getByRole("searchbox"));
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test("transitionExplorerAutoFocus drops originId after reaching targetId so returning to origin clears auto-focus", () => {
  const awaiting = transitionExplorerAutoFocus(
    INITIAL_EXPLORER_AUTO_FOCUS_STATE,
    { originId: "root", targetId: "archive", type: "request" },
  );
  expect(awaiting).toEqual({
    originFocus: null,
    originId: "root",
    source: "drill-in",
    status: "awaiting-target",
    targetId: "archive",
  });

  // Still on origin while navigation commits: remains awaiting-target.
  expect(
    transitionExplorerAutoFocus(awaiting, {
      inContainerView: true,
      noFolderToShow: false,
      selectedId: "root",
      type: "sync-route",
    }),
  ).toBe(awaiting);

  // Arrived at archive: promotes to ready and drops originId.
  const ready = transitionExplorerAutoFocus(awaiting, {
    inContainerView: true,
    noFolderToShow: false,
    selectedId: "archive",
    type: "sync-route",
  });
  expect(ready).toEqual({
    originFocus: null,
    status: "ready",
    targetId: "archive",
  });

  // Navigating back to root before archive consumed focus MUST clear to idle.
  const returnedToOrigin = transitionExplorerAutoFocus(ready, {
    inContainerView: true,
    noFolderToShow: false,
    selectedId: "root",
    type: "sync-route",
  });
  expect(returnedToOrigin).toEqual({ status: "idle" });
});

test("ExplorerInfoContainerRow keeps its row actions kebab keyboard-tabbable", () => {
  const view = render(
    <ul>
      <ExplorerInfoContainerRow
        actions={[
          getGoToContainerAction({
            available: true,
            containerId: "folder-1",
            setSelectedId: () => {},
          }),
        ]}
        containerId="folder-1"
        icon={null}
        label="Projects"
      />
    </ul>,
  );
  const kebab = view.getByRole("button", { name: "Actions for Projects" });
  expect(kebab.tabIndex).toBe(0);
});

test("ExplorerInfoContainerRow applies shared inline item row and icon classes", () => {
  const view = render(
    <ul>
      <ExplorerInfoContainerRow
        actions={[
          getGoToContainerAction({
            available: true,
            containerId: "folder-1",
            setSelectedId: () => {},
          }),
        ]}
        containerId="folder-1"
        icon={null}
        label="Projects"
      />
    </ul>,
  );
  expect(
    view.container.querySelector(".mini-app-item-row-name"),
  ).not.toBeNull();
  const icon = view.container.querySelector(".explorer-folder-icon");
  expect(icon?.classList.contains("mini-app-item-icon")).toBe(true);
  expect(icon?.classList.contains("mini-app-item-icon--inline")).toBe(true);
});
