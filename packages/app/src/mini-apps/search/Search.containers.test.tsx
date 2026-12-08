import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSearchContainerRow,
  defaultContainerContentsPersistence,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { WindowStateProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { createRealSearchSdkFixture } from "../../../test/helpers/realSearchSdkFixture";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { SearchContextMenu } from "../shared/search/SearchContextMenu";
import { SearchResultGrid } from "../shared/search/SearchResultGrid";
import { SearchResultTable } from "../shared/search/SearchResultTable";
import { SEARCH_HIDDEN_COLUMNS_STORAGE_KEY } from "../shared/search/searchResultColumns";
import { SEARCH_LABELS } from "./labels";
import { Search } from "./Search";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  globalThis.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const ROOT_NODE: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root-folder",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const WORK_NODE: ContainerNode = {
  ...ROOT_NODE,
  id: "work-folder",
  name: "Work",
  parentId: "root-folder",
};

const NESTED_FOLDER_ROW: DocumentSearchContainerRow = {
  icon: null,
  id: "work-folder",
  itemKind: "container",
  matchSource: "word",
  parentId: "root-folder",
  syncState: syncedContainerDocumentObjectSyncState,
  title: "Work",
  titleSegments: [{ highlighted: true, text: "Work" }],
  updatedAt: "2026-02-01T10:00:00.000Z",
};

const ROOT_FOLDER_ROW: DocumentSearchContainerRow = {
  icon: null,
  id: "root-folder",
  itemKind: "container",
  matchSource: "word",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  title: "Home",
  titleSegments: [{ highlighted: true, text: "Home" }],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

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
          avatarUrlByLocalId={{}}
          compact={false}
          contextRowKey={null}
          frameRef={createRef<HTMLDivElement>()}
          isSearching={false}
          nodesById={nodesById}
          onOpenContainer={(id) => openedFolders.push(id)}
          onOpenDocument={() => undefined}
          onRowContextMenu={() => undefined}
          onSort={() => undefined}
          online
          rowHeight={56}
          rowOffset={0}
          rows={[NESTED_FOLDER_ROW, ROOT_FOLDER_ROW]}
          sort={{ direction: "asc", key: "relevance" }}
          totalCount={2}
          view="rows"
        />
        <SearchResultGrid
          avatarUrlByLocalId={{}}
          columns={2}
          contextRowKey={null}
          frameRef={createRef<HTMLDivElement>()}
          isSearching={false}
          onOpenContainer={(id) => openedFolders.push(id)}
          onOpenDocument={() => undefined}
          onRowContextMenu={() => undefined}
          onSort={() => undefined}
          rowHeight={136}
          rowOffset={0}
          rows={[NESTED_FOLDER_ROW]}
          sort={{ direction: "asc", key: "relevance" }}
          totalCount={1}
        />
        <SearchContextMenu
          onClose={() => undefined}
          onOpenContainingFolder={(id) => openedFolders.push(id)}
          onOpenDocument={() => undefined}
          onSearchInFolder={(id) => scopedFolders.push(id)}
          openDocumentLabel={SEARCH_LABELS.openInExplorerAction}
          position={{ x: 10, y: 20 }}
          row={NESTED_FOLDER_ROW}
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

    fireEvent.click(
      view.getByRole("button", { name: SEARCH_LABELS.openInExplorerAction }),
    );
    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_LABELS.openContainingFolderAction,
      }),
    );
    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_LABELS.searchInContainingFolderAction,
      }),
    );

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
        onClose={() => undefined}
        onOpenContainingFolder={() => undefined}
        onOpenDocument={() => undefined}
        onSearchInFolder={() => undefined}
        openDocumentLabel={SEARCH_LABELS.openInExplorerAction}
        position={{ x: 10, y: 20 }}
        row={ROOT_FOLDER_ROW}
      />,
    );
    expect(
      view.queryByRole("button", {
        name: SEARCH_LABELS.openContainingFolderAction,
      }),
    ).toBeNull();
  });

  test("Search mini-app finds folders alongside documents and filters to Folder type", async () => {
    const fixture = await createRealSearchSdkFixture(
      "search-mini-app-folders",
      { includeRoadmapDoc: true },
    );
    activeSpies.push(...fixture.spies);
    let view: ReturnType<typeof render> | null = null;
    try {
      const execSql = fixture.database.execSql as ExecSql;
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: null,
          id: "folder-roadmap",
          metadataDocumentId: null,
          name: "Roadmap Archive",
          organizationId: "org-1",
          parentId: "folder-root",
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-01-03T00:00:00.000Z" },
      );

      const happyDomWindow = window as typeof window & {
        happyDOM?: { setURL: (url: string) => void };
      };
      happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
      window.history.replaceState(null, "", "/app/search");
      const miniApps = createMiniApps(() => null);
      view = render(
        <WindowStateProvider>
          <AppNavigationTestProvider
            launcher={{ apps: miniApps }}
            mode="routed"
          >
            <MiniAppBusProvider>
              <Search />
            </MiniAppBusProvider>
          </AppNavigationTestProvider>
        </WindowStateProvider>,
      );

      const input = view.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "Roadmap" } });

      await waitFor(() => {
        expect(
          view?.container.querySelector('[data-container-id="folder-roadmap"]'),
        ).not.toBeNull();
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      // Narrow the type filter to "Folder" so only the container remains.
      const typeSelect = view.getByRole("combobox", {
        name: SEARCH_LABELS.documentTypeFilterLabel,
      });
      fireEvent.click(typeSelect);
      const folderOption = document.body.querySelector<HTMLButtonElement>(
        '.mini-app-select-menu-popover--portal button[role="option"]',
      );
      const allOptions = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '.mini-app-select-menu-popover--portal [role="option"], .mini-app-select-menu-popover--portal button',
        ),
      );
      const folderChoice =
        allOptions.find(
          (button) =>
            button.textContent?.trim() === SEARCH_LABELS.folderTypeLabel,
        ) ?? folderOption;
      if (!folderChoice) {
        throw new Error("Expected Folder option in search type filter menu.");
      }
      fireEvent.click(folderChoice);

      await waitFor(() => {
        expect(
          view?.container.querySelector('[data-container-id="folder-roadmap"]'),
        ).not.toBeNull();
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).toBeNull();
      });

      expect(fixture.loggedErrors).toEqual([]);
    } finally {
      view?.unmount();
      fixture.sdk.dispose();
      fixture.database.close();
    }
  });
});
