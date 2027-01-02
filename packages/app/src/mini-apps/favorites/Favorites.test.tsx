import { afterEach, expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import {
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  BUDGET_SUMMARY,
  FavoritesWindow,
  favoriteFolder,
  mockFavoritesRuntime,
  WORK_FOLDER_ID,
} from "../../../test/helpers/favorites/favoritesRuntime";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import { useAppNavigationState } from "../../navigation/AppNavigationProvider";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../stores/explorer/orphanedDocuments";
import { useFavorites } from "../../stores/favorites/FavoritesProvider";
import type { FavoriteTarget } from "../../stores/favorites/favoritesModel";
import { MINI_APP_TITLES } from "../catalog";
import { useMiniAppMessage } from "../shared/bus/bus";
import { FAVORITES_LABELS } from "./labels";

const restores = undoAfterEach();

afterEach(() => {
  globalThis.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const ROOT_NODE = favoriteFolder("root-folder", "Home", {
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const WORK_NODE = favoriteFolder(WORK_FOLDER_ID, "Work", {
  icon: "briefcase",
  parentId: ROOT_NODE.id,
});

const ORPHAN_SUMMARY: DocumentSummary = {
  containerId: null,
  documentId: "remote-orphan",
  documentKind: "note",
  id: "doc-orphan",
  title: "Recovered Note",
  updatedAt: "2026-02-11T00:00:00.000Z",
};

const HIDDEN_PROFILE_SUMMARY: DocumentSummary = {
  containerId: WORK_FOLDER_ID,
  documentId: "remote-profile",
  documentKind: "organization_profile",
  id: "doc-profile",
  title: "Org Profile",
  updatedAt: "2026-02-12T00:00:00.000Z",
};

function ExplorerRouteProbe() {
  const explorerRoute = useMiniAppRouteSegments("explorer");
  const [focusedContainers, setFocusedContainers] = useState<string[]>([]);
  useMiniAppMessage("explorer", (message) => {
    if (message.type === "focus-container-contents") {
      setFocusedContainers((current) => [...current, message.containerId]);
    }
  });
  return (
    <>
      <output data-testid="explorer-route">
        {explorerRoute.pathSegments.join("/")}
      </output>
      <output data-testid="explorer-focus-messages">
        {focusedContainers.join(",")}
      </output>
    </>
  );
}

function ActiveAppProbe() {
  const { route } = useAppNavigationState();
  return <output data-testid="active-app">{route.appId ?? ""}</output>;
}

const PINS: Readonly<Record<string, FavoriteTarget>> = {
  "Pin Budget Doc": { kind: "document", localId: BUDGET_SUMMARY.id },
  "Pin Hidden Doc": { kind: "document", localId: HIDDEN_PROFILE_SUMMARY.id },
  "Pin Orphan Doc": { kind: "document", localId: ORPHAN_SUMMARY.id },
  "Pin Work Folder": { containerId: WORK_NODE.id, kind: "container" },
};

function AddFavoritesButtons() {
  const { addFavorite } = useFavorites();
  return Object.entries(PINS).map(([label, target]) => (
    <button key={label} onClick={() => addFavorite(target)} type="button">
      {label}
    </button>
  ));
}

const renderFavorites = () =>
  render(
    <FavoritesWindow>
      <AddFavoritesButtons />
      <ActiveAppProbe />
      <ExplorerRouteProbe />
    </FavoritesWindow>,
  );

const shownView = (view: RenderResult, frame: string) =>
  view.container.querySelector(frame)?.getAttribute("data-item-view");
const clickButton = (view: RenderResult, name: string) =>
  fireEvent.click(view.getByRole("button", { name }));

test("the empty list names Explorer by its catalog title and links to it", async () => {
  mockFavoritesRuntime(restores, { nodes: [ROOT_NODE] });

  const view = renderFavorites();
  const link = view.getByRole("button", { name: MINI_APP_TITLES.explorer });
  expect(link.closest("td")?.textContent).toBe(
    `No favorites yet. Add a folder or document from ${MINI_APP_TITLES.explorer}.`,
  );

  expect(view.getByTestId("active-app").textContent).not.toBe("explorer");

  fireEvent.click(link);
  await waitFor(() => {
    expect(view.getByTestId("active-app").textContent).toBe("explorer");
  });
});

test("defaults to compact rows, cycles the three-way view switcher, resolves pinned items, opens in Explorer, and removes favorites", async () => {
  mockFavoritesRuntime(restores, {
    documents: [BUDGET_SUMMARY],
    nodes: [ROOT_NODE, WORK_NODE],
  });

  const view = renderFavorites();

  expect(
    view.getByRole("button", { name: FAVORITES_LABELS.emptyListLink }),
  ).toBeTruthy();
  expect(shownView(view, ".favorites-item-table-wrap")).toBe("rows");

  // Cycle the 3-way view switcher: rows -> large-rows -> grid -> rows.
  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToLargeRows}`,
    }),
  );
  expect(shownView(view, ".favorites-item-table-wrap")).toBe("large-rows");

  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToGrid}`,
    }),
  );
  expect(shownView(view, ".favorites-item-grid-frame")).toBe("grid");

  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToRows}`,
    }),
  );
  expect(shownView(view, ".favorites-item-table-wrap")).toBe("rows");

  // Pin a container and a document; both appear immediately in Favorites.
  clickButton(view, "Pin Work Folder");
  clickButton(view, "Pin Budget Doc");

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Work" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy();
  });
  expect(view.getByText("2 items")).toBeTruthy();

  // Clicking the folder opens it in Explorer and asks Explorer to focus its contents.
  clickButton(view, "Work");
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/work-folder",
    );
    expect(view.getByTestId("explorer-focus-messages").textContent).toBe(
      WORK_FOLDER_ID,
    );
  });

  // Clicking the document opens it in Explorer inside its container.
  clickButton(view, "Q4 Budget");
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "containers/work-folder/documents/doc-budget",
    );
  });

  // Open containing folder via the document row menu.
  clickButton(view, "Actions for Q4 Budget");
  clickButton(view, FAVORITES_LABELS.openContainingFolderAction);
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/work-folder",
    );
    expect(view.getByTestId("explorer-focus-messages").textContent).toBe(
      "work-folder,work-folder",
    );
  });

  // Removing the document via the row actions menu removes it from Favorites.
  clickButton(view, "Actions for Q4 Budget");
  clickButton(view, FAVORITES_LABELS.removeFromFavoritesAction);

  await waitFor(() => {
    expect(view.queryByRole("button", { name: "Q4 Budget" })).toBeNull();
  });
  expect(view.getByText("1 item")).toBeTruthy();
});

test("filters hidden documents, routes verified orphans through recovery, surfaces load failures, and tracks container refresh", async () => {
  const containerRefresh = Promise.withResolvers<void>();
  mockFavoritesRuntime(restores, {
    documents: [ORPHAN_SUMMARY, HIDDEN_PROFILE_SUMMARY],
    nodes: [ROOT_NODE, WORK_NODE],
    orphaned: [ORPHAN_SUMMARY],
    refreshContainers: () => containerRefresh.promise,
  });

  const view = renderFavorites();
  clickButton(view, "Pin Work Folder");
  clickButton(view, "Pin Orphan Doc");
  clickButton(view, "Pin Hidden Doc");

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Recovered Note" })).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Org Profile" })).toBeNull();

  // Clicking a verified orphan routes through Explorer's Recovery collection.
  clickButton(view, "Recovered Note");
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      `containers/${EXPLORER_ORPHANED_DOCUMENTS_ID}/documents/doc-orphan`,
    );
  });

  // Refresh tracks in-flight container refresh even after documents settle.
  clickButton(view, "Refresh Probe (idle)");
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (busy)" }),
    ).toBeTruthy();
  });
  containerRefresh.resolve();
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (idle)" }),
    ).toBeTruthy();
  });
  view.unmount();

  // Document load failure surfaces the error message.
  mockFavoritesRuntime(restores, {
    loadDocumentError: new Error("Failed reading favorites"),
    nodes: [ROOT_NODE, WORK_NODE],
  });
  const failingView = renderFavorites();
  clickButton(failingView, "Pin Budget Doc");
  await waitFor(() => {
    expect(failingView.getByText("Failed reading favorites")).toBeTruthy();
  });
});
