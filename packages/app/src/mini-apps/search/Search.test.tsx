import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSearchResultRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { CONTAINER_SELECT_LABELS } from "../shared/containers/ContainerSelect";
import { SearchContextMenu } from "../shared/search/SearchContextMenu";
import { SearchResultGrid } from "../shared/search/SearchResultGrid";
import { SearchResultTable } from "../shared/search/SearchResultTable";
import { SearchHighlightedText } from "../shared/search/SearchSnippet";
import { SEARCH_HIDDEN_COLUMNS_STORAGE_KEY } from "../shared/search/searchResultColumns";
import { SEARCH_LABELS } from "./labels";
import {
  ALL_DOCUMENT_TYPES_FILTER,
  SearchToolbar,
} from "./results/SearchToolbar";
import { formatSearchRouteSegments, parseSearchRouteSegments } from "./routes";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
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

const SAMPLE_RESULT: DocumentSearchResultRow = {
  containerId: "work-folder",
  documentId: "remote-1",
  documentKind: "note",
  linkedContainerCount: 2,
  localId: "doc-budget",
  matchSource: "word",
  snippet: {
    field: "body",
    segments: [
      { highlighted: false, text: "Review " },
      { highlighted: true, text: "budget" },
      { highlighted: false, text: " numbers for Q4." },
    ],
  },
  syncState: syncedContainerDocumentObjectSyncState,
  title: "Q4 Budget Plan",
  titleSegments: [
    { highlighted: false, text: "Q4 " },
    { highlighted: true, text: "Budget" },
    { highlighted: false, text: " Plan" },
  ],
  updatedAt: "2026-02-01T12:00:00.000Z",
};

describe("Search routes", () => {
  test("parses and formats global and folder-scoped routes", () => {
    expect(parseSearchRouteSegments([])).toEqual({ kind: "global" });
    expect(parseSearchRouteSegments(["containers", "work-folder"])).toEqual({
      containerId: "work-folder",
      kind: "folder",
    });
    expect(formatSearchRouteSegments({ kind: "global" })).toEqual([]);
    expect(
      formatSearchRouteSegments({ containerId: "work-folder", kind: "folder" }),
    ).toEqual(["containers", "work-folder"]);
  });
});

describe("Search UI components", () => {
  test("SearchToolbar switches between global and current-folder scope with matching controls", () => {
    const scopeChanges: Array<"folder" | "global"> = [];
    const folderChanges: string[] = [];
    const queryChanges: string[] = [];
    const trashChanges: boolean[] = [];

    const view = render(
      <SearchToolbar
        currentFolderName="Work"
        documentKindFilter={ALL_DOCUMENT_TYPES_FILTER}
        folderOptions={[
          { icon: null, id: "root-folder", label: "Home" },
          {
            icon: null,
            id: "work-folder",
            label: "Work",
            secondaryLabel: "Home",
          },
        ]}
        hasQuery
        includeSubfolders
        includeTrash={false}
        onChangeDocumentKindFilter={() => undefined}
        onChangeIncludeSubfolders={() => undefined}
        onChangeIncludeTrash={(checked) => trashChanges.push(checked)}
        onChangeQuery={(value) => queryChanges.push(value)}
        onChangeScopeKind={(kind) => scopeChanges.push(kind)}
        onChangeSelectedFolderId={(id) => folderChanges.push(id)}
        query="budget"
        scopeKind="global"
        selectedFolderId="work-folder"
        totalCount={1}
      />,
    );

    expect(view.getByText("1 match")).toBeTruthy();
    fireEvent.click(
      view.getByRole("button", { name: "Current folder (Work)" }),
    );
    expect(scopeChanges).toEqual(["folder"]);

    fireEvent.click(view.getByLabelText(SEARCH_LABELS.includeTrashLabel));
    expect(trashChanges).toEqual([true]);

    fireEvent.click(
      view.getByRole("button", { name: SEARCH_LABELS.clearQueryAction }),
    );
    expect(queryChanges).toEqual([""]);

    view.rerender(
      <SearchToolbar
        currentFolderName="Work"
        documentKindFilter={ALL_DOCUMENT_TYPES_FILTER}
        folderOptions={[
          { icon: null, id: "root-folder", label: "Home" },
          {
            icon: null,
            id: "work-folder",
            label: "Work",
            secondaryLabel: "Home",
          },
        ]}
        hasQuery
        includeSubfolders
        includeTrash={false}
        onChangeDocumentKindFilter={() => undefined}
        onChangeIncludeSubfolders={() => undefined}
        onChangeIncludeTrash={() => undefined}
        onChangeQuery={() => undefined}
        onChangeScopeKind={() => undefined}
        onChangeSelectedFolderId={(id) => folderChanges.push(id)}
        query="budget"
        scopeKind="folder"
        selectedFolderId="work-folder"
        totalCount={1}
      />,
    );

    expect(
      view.getByLabelText(SEARCH_LABELS.includeSubfoldersLabel),
    ).toBeTruthy();
    const folderSelect = view.getByRole("combobox", {
      name: SEARCH_LABELS.folderPickerLabel,
    });
    fireEvent.click(folderSelect);
    const folderFilter = view.getByRole("textbox", {
      name: CONTAINER_SELECT_LABELS.searchPlaceholder,
    });
    fireEvent.change(folderFilter, { target: { value: "home" } });
    fireEvent.click(view.getByRole("option", { name: "Home" }));
    expect(folderChanges).toEqual(["root-folder"]);

    // Both folder and type dropdowns portal to document.body so long labels fit.
    const typeSelect = view.getByRole("combobox", {
      name: SEARCH_LABELS.documentTypeFilterLabel,
    });
    fireEvent.click(typeSelect);
    expect(
      document.body.querySelector(
        ".menu .mini-app-select-menu-popover--portal",
      ),
    ).not.toBeNull();
  });

  test("SearchResultTable renders highlighted title, snippet, folder path, and opens documents", () => {
    // Folder is hidden by default; opt in to check the path and linked badge.
    globalThis.localStorage.setItem(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY, "[]");
    const opened: DocumentSearchResultRow[] = [];
    const contextRows: DocumentSearchResultRow[] = [];
    const nodesById = new Map<string, ContainerNode>([
      [ROOT_NODE.id, ROOT_NODE],
      [WORK_NODE.id, WORK_NODE],
    ]);

    const view = render(
      <SearchResultTable
        avatarUrlByLocalId={{}}
        compact={false}
        contextRowLocalId={null}
        frameRef={createRef<HTMLDivElement>()}
        isSearching={false}
        nodesById={nodesById}
        onOpenDocument={(row) => opened.push(row)}
        onRowContextMenu={(_event, row) => contextRows.push(row)}
        onSort={() => undefined}
        online
        rowHeight={56}
        rowOffset={0}
        rows={[SAMPLE_RESULT]}
        sort={{ direction: "asc", key: "relevance" }}
        totalCount={1}
        view="rows"
      />,
    );

    const marks = Array.from(view.container.querySelectorAll("mark")).map(
      (element) => element.textContent,
    );
    expect(marks).toEqual(["Budget", "budget"]);
    expect(view.getByText("Home / Work")).toBeTruthy();
    expect(view.getByText("+1")).toBeTruthy();

    const rowButton = view.container.querySelector(
      '[data-document-local-id="doc-budget"]',
    );
    if (!rowButton) {
      throw new Error("Expected search result row button.");
    }
    fireEvent.click(rowButton);
    expect(opened.map((row) => row.localId)).toEqual(["doc-budget"]);

    fireEvent.click(
      view.getByRole("button", {
        name: `${SEARCH_LABELS.actionsButtonPrefix} Q4 Budget Plan`,
      }),
    );
    expect(contextRows.map((row) => row.localId)).toEqual(["doc-budget"]);
  });

  test("SearchResultGrid and SearchContextMenu dispatch open and folder actions", () => {
    const openedDocs: string[] = [];
    const openedFolders: string[] = [];
    const scopedFolders: string[] = [];
    let closedCount = 0;

    const view = render(
      <>
        <SearchResultGrid
          avatarUrlByLocalId={{}}
          columns={2}
          contextRowLocalId={null}
          frameRef={createRef<HTMLDivElement>()}
          isSearching={false}
          onOpenDocument={(row) => openedDocs.push(row.localId)}
          onRowContextMenu={() => undefined}
          onSort={() => undefined}
          rowHeight={136}
          rowOffset={0}
          rows={[SAMPLE_RESULT]}
          sort={{ direction: "asc", key: "relevance" }}
          totalCount={1}
        />
        <SearchContextMenu
          onClose={() => {
            closedCount += 1;
          }}
          onOpenContainingFolder={(id) => openedFolders.push(id)}
          onOpenDocument={(row) => openedDocs.push(row.localId)}
          onSearchInFolder={(id) => scopedFolders.push(id)}
          openDocumentLabel={SEARCH_LABELS.openInExplorerAction}
          position={{ x: 10, y: 20 }}
          row={SAMPLE_RESULT}
        />
      </>,
    );

    const tile = view.container.querySelector(
      '[data-document-local-id="doc-budget"]',
    );
    if (!tile) {
      throw new Error("Expected grid tile.");
    }
    fireEvent.click(tile);
    expect(openedDocs).toEqual(["doc-budget"]);

    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_LABELS.openContainingFolderAction,
      }),
    );
    expect(openedFolders).toEqual(["work-folder"]);
    expect(closedCount).toBe(1);

    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_LABELS.searchInContainingFolderAction,
      }),
    );
    expect(scopedFolders).toEqual(["work-folder"]);
  });

  test("SearchResultTable and SearchResultGrid do not render transient searching copy while busy", () => {
    const view = render(
      <>
        <SearchResultTable
          avatarUrlByLocalId={{}}
          compact={false}
          contextRowLocalId={null}
          frameRef={createRef<HTMLDivElement>()}
          isSearching
          nodesById={new Map()}
          onOpenDocument={() => undefined}
          onRowContextMenu={() => undefined}
          onSort={() => undefined}
          online
          rowHeight={56}
          rowOffset={0}
          rows={[]}
          sort={{ direction: "asc", key: "relevance" }}
          totalCount={0}
          view="rows"
        />
        <SearchResultGrid
          avatarUrlByLocalId={{}}
          columns={2}
          contextRowLocalId={null}
          frameRef={createRef<HTMLDivElement>()}
          isSearching
          onOpenDocument={() => undefined}
          onRowContextMenu={() => undefined}
          onSort={() => undefined}
          rowHeight={136}
          rowOffset={0}
          rows={[]}
          sort={{ direction: "asc", key: "relevance" }}
          totalCount={0}
        />
      </>,
    );

    expect(view.queryByText(/Searching/i)).toBeNull();
    const busyFrames = view.container.querySelectorAll('[aria-busy="true"]');
    expect(busyFrames.length).toBe(2);
  });

  test("SearchHighlightedText renders literal text safely without HTML injection", () => {
    const view = render(
      <SearchHighlightedText
        segments={[
          { highlighted: true, text: "<script>alert(1)</script>" },
          { highlighted: false, text: " plain" },
        ]}
      />,
    );
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.querySelector("mark")?.textContent).toBe(
      "<script>alert(1)</script>",
    );
  });

  test("SearchToolbar ArrowDown focuses results and Escape clears query", () => {
    const queryChanges: string[] = [];
    let focusedResults = 0;

    const view = render(
      <SearchToolbar
        currentFolderName="Work"
        documentKindFilter={ALL_DOCUMENT_TYPES_FILTER}
        folderOptions={[]}
        hasQuery
        includeSubfolders
        includeTrash={false}
        onChangeDocumentKindFilter={() => undefined}
        onChangeIncludeSubfolders={() => undefined}
        onChangeIncludeTrash={() => undefined}
        onChangeQuery={(value) => queryChanges.push(value)}
        onChangeScopeKind={() => undefined}
        onChangeSelectedFolderId={() => undefined}
        onFocusResults={() => {
          focusedResults += 1;
          return true;
        }}
        query="budget"
        scopeKind="global"
        selectedFolderId={null}
        totalCount={1}
      />,
    );

    const input = view.getByRole("searchbox", {
      name: SEARCH_LABELS.queryInputLabel,
    });
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(focusedResults).toBe(1);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(queryChanges).toEqual([""]);

    // When no result can be focused (onFocusResults returns false), ArrowDown
    // must not call preventDefault so native text-input movement stays intact.
    view.rerender(
      <SearchToolbar
        currentFolderName="Work"
        documentKindFilter={ALL_DOCUMENT_TYPES_FILTER}
        folderOptions={[]}
        hasQuery
        includeSubfolders
        includeTrash={false}
        onChangeDocumentKindFilter={() => undefined}
        onChangeIncludeSubfolders={() => undefined}
        onChangeIncludeTrash={() => undefined}
        onChangeQuery={(value) => queryChanges.push(value)}
        onChangeScopeKind={() => undefined}
        onChangeSelectedFolderId={() => undefined}
        onFocusResults={() => false}
        query="budget"
        scopeKind="global"
        selectedFolderId={null}
        totalCount={0}
      />,
    );
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true);
  });

  test("SearchResultTable supports roving arrow navigation, Enter open, and Shift+F10 context menu", () => {
    const secondResult: DocumentSearchResultRow = {
      ...SAMPLE_RESULT,
      documentId: "remote-2",
      localId: "doc-roadmap",
      title: "Roadmap",
      titleSegments: [{ highlighted: false, text: "Roadmap" }],
    };
    const openedDocs: string[] = [];
    const contextDocs: string[] = [];

    const view = render(
      <SearchResultTable
        avatarUrlByLocalId={{}}
        compact={false}
        contextRowLocalId={null}
        frameRef={createRef<HTMLDivElement>()}
        isSearching={false}
        nodesById={
          new Map([
            [ROOT_NODE.id, ROOT_NODE],
            [WORK_NODE.id, WORK_NODE],
          ])
        }
        onOpenDocument={(row) => openedDocs.push(row.localId)}
        onRowContextMenu={(event, row) => {
          event.preventDefault();
          contextDocs.push(row.localId);
        }}
        onSort={() => undefined}
        online
        rowHeight={56}
        rowOffset={0}
        rows={[SAMPLE_RESULT, secondResult]}
        sort={{ direction: "asc", key: "relevance" }}
        totalCount={2}
        view="rows"
      />,
    );

    const budgetBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-document-local-id="doc-budget"]',
    );
    const roadmapBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-document-local-id="doc-roadmap"]',
    );
    if (!budgetBtn || !roadmapBtn) {
      throw new Error("Expected two search result row buttons.");
    }

    expect(budgetBtn.tabIndex).toBe(0);
    expect(roadmapBtn.tabIndex).toBe(-1);

    budgetBtn.focus();
    fireEvent.keyDown(budgetBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(roadmapBtn);

    fireEvent.keyDown(roadmapBtn, { key: "Enter" });
    expect(openedDocs).toEqual(["doc-roadmap"]);

    fireEvent.keyDown(roadmapBtn, { key: "F10", shiftKey: true });
    expect(contextDocs).toEqual(["doc-roadmap"]);
  });
});
