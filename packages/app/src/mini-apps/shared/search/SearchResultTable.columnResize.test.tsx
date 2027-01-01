import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  colWidths,
  doubleClickHandle,
  mockHeadingWidths,
  pressHandle,
  readStoredJson,
} from "../../../../test/helpers/columnResize";
import { createContainerNode } from "../../../../test/helpers/explorer-store/containerNodeFixtures";
import {
  makeSearchDocumentRow,
  makeSearchResultTableProps,
} from "../../../../test/helpers/search/searchResultFixtures";
import { MINI_APP_TABLE_DATE_COLUMN_WIDTH } from "../../../components/mini-app/MiniAppTable";
import {
  SEARCH_COLUMN_WIDTHS_STORAGE_KEY,
  SearchResultTable,
  type SearchResultTableProps,
} from "./SearchResultTable";
import { SEARCH_HIDDEN_COLUMNS_STORAGE_KEY } from "./searchResultColumns";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

const HOME = createContainerNode("root-folder", {
  name: "Home",
  parentId: null,
});
const NODES_BY_ID = new Map([[HOME.id, HOME]]);

const SAMPLE_RESULT = makeSearchDocumentRow({ containerId: HOME.id });

// Header widths with Folder shown and Sync hidden, so the kebab follows
// Modified.
const DEFAULT_HEADER_WIDTHS = [360, 192, 128, 210, 36];

// Folder is opt-in; resize tests turn it on so its handles sit between two
// text columns.
function showFolderColumn() {
  globalThis.localStorage.setItem(
    SEARCH_HIDDEN_COLUMNS_STORAGE_KEY,
    JSON.stringify(["sync"]),
  );
}

function renderSearchTable(overrides: Partial<SearchResultTableProps> = {}) {
  return render(
    <SearchResultTable
      {...makeSearchResultTableProps({
        nodesById: NODES_BY_ID,
        rows: [SAMPLE_RESULT],
        ...overrides,
      })}
    />,
  );
}

function mockHeaderWidths() {
  return mockHeadingWidths((_heading, index) => DEFAULT_HEADER_WIDTHS[index]);
}

let rectSpy: ReturnType<typeof mockHeaderWidths> | null = null;

afterEach(() => {
  cleanup();
  rectSpy?.mockRestore();
  rectSpy = null;
  globalThis.localStorage.clear();
  document.body.style.userSelect = "";
});

describe("SearchResultTable column resizing", () => {
  test("unfolded search table offers resize handles between text columns and reserves its floor", () => {
    const view = renderSearchTable();

    expect(
      view
        .getAllByRole("separator")
        .map((handle) => handle.getAttribute("aria-label")),
    ).toEqual([
      `Resize ${SEARCH_RESULT_LABELS.nameColumn} and ${SEARCH_RESULT_LABELS.typeColumn} columns`,
      `Resize ${SEARCH_RESULT_LABELS.typeColumn} and ${SEARCH_RESULT_LABELS.modifiedColumn} columns`,
    ]);

    expect(colWidths(view.container)).toEqual([
      "",
      "8rem",
      MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      "var(--mini-app-row-actions-column-width, 2.25rem)",
    ]);
    expect(view.getByRole("table").style.minWidth).toBe(
      `calc(14rem + 8rem + ${MINI_APP_TABLE_DATE_COLUMN_WIDTH} + var(--mini-app-row-actions-column-width, 2.25rem))`,
    );

    for (const name of [
      SEARCH_RESULT_LABELS.nameColumn,
      SEARCH_RESULT_LABELS.typeColumn,
      SEARCH_RESULT_LABELS.modifiedColumn,
      SEARCH_RESULT_LABELS.actionsColumn,
    ]) {
      expect(view.getByRole("columnheader", { name })).toBeTruthy();
    }
  });

  test("dragging a handle trades width, persists it, and double-clicking resets to declared widths", () => {
    showFolderColumn();
    rectSpy = mockHeaderWidths();
    const view = renderSearchTable();
    const folderTypeHandle = view.getByRole("separator", {
      name: `Resize ${SEARCH_RESULT_LABELS.folderColumn} and ${SEARCH_RESULT_LABELS.typeColumn} columns`,
    });

    pressHandle(folderTypeHandle, 550);
    fireEvent.pointerMove(folderTypeHandle, { clientX: 590, pointerId: 1 });
    fireEvent.pointerUp(folderTypeHandle, { pointerId: 1 });

    expect(colWidths(view.container)).toEqual([
      "",
      "232px",
      "88px",
      MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      "var(--mini-app-row-actions-column-width, 2.25rem)",
    ]);
    expect(readStoredJson(SEARCH_COLUMN_WIDTHS_STORAGE_KEY)).toEqual({
      folder: 232,
      type: 88,
    });

    // Remounting reads the persisted widths back.
    view.unmount();
    const remounted = renderSearchTable();
    expect(colWidths(remounted.container).slice(0, 3)).toEqual([
      "",
      "232px",
      "88px",
    ]);

    doubleClickHandle(
      remounted.getByRole("separator", {
        name: `Resize ${SEARCH_RESULT_LABELS.folderColumn} and ${SEARCH_RESULT_LABELS.typeColumn} columns`,
      }),
    );
    expect(colWidths(remounted.container).slice(0, 3)).toEqual([
      "",
      "12rem",
      "8rem",
    ]);
    expect(
      globalThis.localStorage.getItem(SEARCH_COLUMN_WIDTHS_STORAGE_KEY),
    ).toBeNull();
  });

  test("restores saved column widths while ignoring fill and non-resizable entries", () => {
    // Sync is opt-in; turn it on so its stored width is shown to be ignored.
    globalThis.localStorage.setItem(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY, "[]");
    globalThis.localStorage.setItem(
      SEARCH_COLUMN_WIDTHS_STORAGE_KEY,
      JSON.stringify({
        actions: 100,
        folder: 240,
        modified: 180,
        name: 500,
        sync: 120,
      }),
    );

    const view = renderSearchTable();
    expect(colWidths(view.container)).toEqual([
      "",
      "240px",
      "8rem",
      "180px",
      "2.5rem",
      "var(--mini-app-row-actions-column-width, 2.25rem)",
    ]);
  });

  test("arrow keys nudge a focused handle and persist the updated widths", () => {
    showFolderColumn();
    rectSpy = mockHeaderWidths();
    const view = renderSearchTable();
    const nameFolderHandle = view.getByRole("separator", {
      name: `Resize ${SEARCH_RESULT_LABELS.nameColumn} and ${SEARCH_RESULT_LABELS.folderColumn} columns`,
    });

    fireEvent.keyDown(nameFolderHandle, { key: "ArrowLeft" });
    expect(readStoredJson(SEARCH_COLUMN_WIDTHS_STORAGE_KEY)).toEqual({
      folder: 202,
    });
    expect(colWidths(view.container)[1]).toBe("202px");
  });

  test("folded search table has nothing to resize", () => {
    const view = renderSearchTable({ compact: true });

    expect(view.queryAllByRole("separator")).toEqual([]);
    expect(view.getByRole("table").style.minWidth).toBe("");
  });
});

describe("SearchResultTable column menu", () => {
  function toggleColumn(
    view: ReturnType<typeof renderSearchTable>,
    name: string,
  ) {
    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_RESULT_LABELS.columnsMenuButton,
      }),
    );
    fireEvent.click(view.getByRole("checkbox", { name }));
  }

  test("hides Folder and Sync by default and carries the gear in the kebab heading", () => {
    const view = renderSearchTable();
    const lastHeaderCell = Array.from(
      view.container.querySelectorAll("thead th"),
    ).at(-1);

    expect(view.container.querySelectorAll("thead th")).toHaveLength(4);
    expect(
      view.queryByRole("columnheader", {
        name: SEARCH_RESULT_LABELS.folderColumn,
      }),
    ).toBeNull();
    expect(view.container.querySelector(".search-result-folder")).toBeNull();
    expect(view.container.querySelector(".search-sync-badge")).toBeNull();
    expect(
      lastHeaderCell?.classList.contains("mini-app-row-actions-column"),
    ).toBe(true);
    expect(
      lastHeaderCell?.contains(
        view.getByRole("button", {
          name: SEARCH_RESULT_LABELS.columnsMenuButton,
        }),
      ),
    ).toBe(true);
  });

  test("turning Sync on shows its badge column and remembers the choice", () => {
    const view = renderSearchTable();

    toggleColumn(
      view,
      `${SEARCH_RESULT_LABELS.syncColumn} ${SEARCH_RESULT_LABELS.columnsMenuStateOff}`,
    );

    expect(view.container.querySelector(".search-sync-badge")).not.toBeNull();
    expect(
      view.getByRole("columnheader", { name: SEARCH_RESULT_LABELS.syncColumn }),
    ).toBeTruthy();
    expect(colWidths(view.container).at(-2)).toBe("2.5rem");
    expect(readStoredJson(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY)).toEqual([
      "folder",
    ]);

    view.unmount();
    const remounted = renderSearchTable();
    expect(
      remounted.container.querySelector(".search-sync-badge"),
    ).not.toBeNull();
  });

  test("turning Folder on shows its heading and cells and remembers the choice", () => {
    const view = renderSearchTable();

    toggleColumn(
      view,
      `${SEARCH_RESULT_LABELS.folderColumn} ${SEARCH_RESULT_LABELS.columnsMenuStateOff}`,
    );

    expect(
      view.getByRole("columnheader", {
        name: SEARCH_RESULT_LABELS.folderColumn,
      }),
    ).toBeTruthy();
    expect(
      view.container.querySelector(".search-result-folder"),
    ).not.toBeNull();
    expect(colWidths(view.container)).toEqual([
      "",
      "12rem",
      "8rem",
      MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      "var(--mini-app-row-actions-column-width, 2.25rem)",
    ]);
    expect(readStoredJson(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY)).toEqual(["sync"]);

    view.unmount();
    const remounted = renderSearchTable();
    expect(
      remounted.container.querySelector(".search-result-folder"),
    ).not.toBeNull();
  });

  test("turning Type off drops its heading and cells and remembers the choice", () => {
    const view = renderSearchTable();
    expect(view.getByText("Note")).toBeTruthy();

    toggleColumn(
      view,
      `${SEARCH_RESULT_LABELS.typeColumn} ${SEARCH_RESULT_LABELS.columnsMenuStateOn}`,
    );

    expect(
      view.queryByRole("columnheader", {
        name: SEARCH_RESULT_LABELS.typeColumn,
      }),
    ).toBeNull();
    expect(view.queryByText("Note")).toBeNull();
    expect(colWidths(view.container)).toEqual([
      "",
      MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      "var(--mini-app-row-actions-column-width, 2.25rem)",
    ]);
    expect(readStoredJson(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY)).toEqual([
      "folder",
      "sync",
      "type",
    ]);
  });

  test("folded search table has no column menu", () => {
    const view = renderSearchTable({ compact: true });

    expect(
      view.queryByRole("button", {
        name: SEARCH_RESULT_LABELS.columnsMenuButton,
      }),
    ).toBeNull();
  });
});
