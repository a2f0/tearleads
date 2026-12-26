import { afterEach, describe, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { seedEngineSearchContainer } from "../../../test/helpers/realSearchSdkFixture";
import {
  makeSearchContainerRow,
  makeSearchContextMenuProps,
  makeSearchResultGridProps,
  makeSearchResultTableProps,
} from "../../../test/helpers/search/searchResultFixtures";
import {
  queryContainerRow,
  queryDocumentRow,
  selectPortalTypeFilterOption,
  withRealSearchSdk,
} from "../../../test/helpers/search/searchShellHarness";
import {
  createSpyCleanup,
  makeSearchContainerNode,
  renderStandaloneSearch,
} from "../../../test/helpers/search/searchTestHarness";
import { SearchContextMenu } from "../shared/search/SearchContextMenu";
import { SearchResultGrid } from "../shared/search/SearchResultGrid";
import { SearchResultTable } from "../shared/search/SearchResultTable";
import { SEARCH_HIDDEN_COLUMNS_STORAGE_KEY } from "../shared/search/searchResultColumns";
import { SEARCH_LABELS } from "./labels";

const spies = createSpyCleanup({
  clearLocalStorage: true,
  resetHistory: true,
});

afterEach(() => spies.reset());

const ROOT_NODE = makeSearchContainerNode({ id: "root-folder", name: "Home" });
const WORK_NODE = makeSearchContainerNode({
  id: "work-folder",
  name: "Work",
  parentId: "root-folder",
});

const NESTED_FOLDER_ROW = makeSearchContainerRow();
const ROOT_FOLDER_ROW = makeSearchContainerRow({
  id: "root-folder",
  parentId: null,
  title: "Home",
  titleSegments: [{ highlighted: true, text: "Home" }],
  updatedAt: "2026-01-01T00:00:00.000Z",
});

describe("Search folder (container) results", () => {
  test("SearchResultTable, SearchResultGrid, and SearchContextMenu render and open folder results", () => {
    globalThis.localStorage.setItem(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY, "[]");
    const openedFolders: string[] = [];
    const scopedFolders: string[] = [];
    const nodesById = new Map<string, ContainerNode>([
      [ROOT_NODE.id, ROOT_NODE],
      [WORK_NODE.id, WORK_NODE],
    ]);

    const view = render(
      <>
        <SearchResultTable
          {...makeSearchResultTableProps({
            nodesById,
            onOpenContainer: (id) => openedFolders.push(id),
            rows: [NESTED_FOLDER_ROW, ROOT_FOLDER_ROW],
          })}
        />
        <SearchResultGrid
          {...makeSearchResultGridProps({
            onOpenContainer: (id) => openedFolders.push(id),
            rows: [NESTED_FOLDER_ROW],
          })}
        />
        <SearchContextMenu
          {...makeSearchContextMenuProps({
            onOpenContainingFolder: (id) => openedFolders.push(id),
            onSearchInFolder: (id) => scopedFolders.push(id),
            row: NESTED_FOLDER_ROW,
          })}
        />
      </>,
    );

    const tableFolderButton = view.container.querySelector(
      '.search-item-table-wrap [data-container-id="work-folder"]',
    );
    if (!tableFolderButton) {
      throw new Error("Expected folder row in SearchResultTable.");
    }
    fireEvent.click(tableFolderButton);

    const gridFolderTile = view.container.querySelector(
      '.search-item-grid-frame [data-container-id="work-folder"]',
    );
    if (!gridFolderTile) {
      throw new Error("Expected folder tile in SearchResultGrid.");
    }
    fireEvent.click(gridFolderTile);

    for (const action of [
      SEARCH_LABELS.openInExplorerAction,
      SEARCH_LABELS.openContainingFolderAction,
      SEARCH_LABELS.searchInContainingFolderAction,
    ]) {
      fireEvent.click(view.getByRole("button", { name: action }));
    }

    expect(openedFolders).toEqual([
      "work-folder",
      "work-folder",
      "work-folder",
      "root-folder",
    ]);
    expect(scopedFolders).toEqual(["work-folder"]);

    // Root folders have no parent folder action in the context menu.
    view.rerender(
      <SearchContextMenu
        {...makeSearchContextMenuProps({ row: ROOT_FOLDER_ROW })}
      />,
    );
    expect(
      view.queryByRole("button", {
        name: SEARCH_LABELS.openContainingFolderAction,
      }),
    ).toBeNull();
  });

  test("Search mini-app finds folders alongside documents and filters to Folder type", async () => {
    await withRealSearchSdk(
      "search-mini-app-folders",
      spies,
      async ({ engineClient, loggedErrors, setView }) => {
        await seedEngineSearchContainer(engineClient, {
          id: "folder-roadmap",
          name: "Roadmap Archive",
          parentId: "folder-root",
        });

        const view = renderStandaloneSearch();
        setView(view);

        fireEvent.change(view.getByRole("searchbox"), {
          target: { value: "Roadmap" },
        });

        await waitFor(() => {
          expect(queryContainerRow(view, "folder-roadmap")).not.toBeNull();
          expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();
        });

        // Narrow the type filter to "Folder" so only the container remains.
        selectPortalTypeFilterOption(view, SEARCH_LABELS.folderTypeLabel);

        await waitFor(() => {
          expect(queryContainerRow(view, "folder-roadmap")).not.toBeNull();
          expect(queryDocumentRow(view, "doc-roadmap")).toBeNull();
        });

        expect(loggedErrors).toEqual([]);
      },
      { includeRoadmapDoc: true },
    );
  });
});
