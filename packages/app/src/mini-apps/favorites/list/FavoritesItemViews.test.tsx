import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  type ContainerItemRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef, type ReactElement } from "react";
import { DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS } from "../../shared/explorer-items/itemColumnIds";
import { FavoritesContextMenu } from "../context-menu/FavoritesContextMenu";
import { FAVORITES_LABELS } from "../labels";
import { FavoritesItemGrid } from "./FavoritesItemGrid";
import { FavoritesItemTable } from "./FavoritesItemTable";
import type { FavoritesListProps } from "./favoritesListProps";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const FOLDER_ROW: ContainerItemRow = {
  createdAt: "2026-01-01T00:00:00.000Z",
  icon: "briefcase",
  id: "folder-work",
  itemKind: "container",
  name: "Work",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: "2026-02-01T00:00:00.000Z",
};

const NOTE_ROW: ContainerItemRow = {
  avatar: null,
  containerId: "folder-work",
  createdAt: "2026-01-02T00:00:00.000Z",
  documentId: "remote-note-1",
  documentKind: "note",
  itemKind: "document",
  localId: "doc-plan",
  name: "Q4 Plan",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: "2026-02-02T00:00:00.000Z",
};

/** A list of `rows` that records what the user does with it. */
function favoritesList(rows: ReadonlyArray<ContainerItemRow>) {
  const opened: ContainerItemRow[] = [];
  const menuOpened: ContainerItemRow[] = [];
  const sorted: string[] = [];
  const onOpenExplorer = mock();
  const props: FavoritesListProps = {
    avatarUrlByLocalId: {},
    contextRowKey: null,
    currentSelfContactLocalId: null,
    currentSigningFingerprint: null,
    currentUserId: null,
    error: null,
    frame: null,
    frameRef: createRef(),
    isLoading: false,
    onItemContextMenu: (_event, row) => menuOpened.push(row),
    onOpenExplorer,
    onOpenItem: (row) => opened.push(row),
    onSort: (key) => sorted.push(key),
    resetKey: "name:asc",
    rowHeight: 36,
    rowOffset: 0,
    rows,
    sort: { direction: "asc", key: "name" },
    totalCount: rows.length,
  };
  return { menuOpened, onOpenExplorer, opened, props, sorted };
}

describe("Favorites item views", () => {
  test("FavoritesItemTable renders rows and large-rows views with Explorer columns and activation", () => {
    const list = favoritesList([FOLDER_ROW, NOTE_ROW]);
    const table = (
      view: "large-rows" | "rows",
      rowHeight: number,
    ): ReactElement => (
      <FavoritesItemTable
        {...list.props}
        compact={false}
        hiddenColumns={new Set(DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS)}
        online
        rowHeight={rowHeight}
        toggleColumn={() => undefined}
        view={view}
      />
    );
    const view = render(table("rows", 36));

    const frame = view.container.querySelector(".favorites-item-table-wrap");
    expect(frame?.getAttribute("data-item-view")).toBe("rows");
    expect(view.getByRole("button", { name: "Work" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Q4 Plan" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Work" }));
    fireEvent.click(view.getByRole("button", { name: "Q4 Plan" }));
    expect(list.opened).toEqual([FOLDER_ROW, NOTE_ROW]);

    fireEvent.click(view.getByRole("button", { name: "Actions for Work" }));
    expect(list.menuOpened).toEqual([FOLDER_ROW]);

    fireEvent.click(view.getByRole("button", { name: "Type" }));
    expect(list.sorted).toEqual(["type"]);

    view.rerender(table("large-rows", 96));

    expect(
      view.container
        .querySelector(".favorites-item-table-wrap")
        ?.getAttribute("data-item-view"),
    ).toBe("large-rows");
    expect(
      view.container.querySelectorAll(".mini-app-item-thumb").length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("FavoritesItemGrid renders square tiles with compact sort header and opens items on click", () => {
    const list = favoritesList([FOLDER_ROW, NOTE_ROW]);
    const view = render(
      <FavoritesItemGrid {...list.props} columns={3} rowHeight={136} />,
    );

    const frame = view.container.querySelector(".favorites-item-grid-frame");
    expect(frame?.getAttribute("data-item-view")).toBe("grid");

    fireEvent.click(view.getByRole("button", { name: "Work" }));
    fireEvent.contextMenu(view.getByRole("button", { name: "Q4 Plan" }));
    expect(list.opened).toEqual([FOLDER_ROW]);
    expect(list.menuOpened).toEqual([NOTE_ROW]);
  });

  test("Enter on a tile opens its item", () => {
    const list = favoritesList([FOLDER_ROW, NOTE_ROW]);
    const view = render(
      <FavoritesItemGrid {...list.props} columns={3} rowHeight={136} />,
    );

    fireEvent.keyDown(view.getByRole("button", { name: "Q4 Plan" }), {
      key: "Enter",
    });
    expect(list.opened).toEqual([NOTE_ROW]);
  });

  test.each<[string, Partial<FavoritesListProps>]>([
    [FAVORITES_LABELS.loadingLabel, { error: "Failed", isLoading: true }],
    ["Failed", { error: "Failed" }],
  ])("a list with nothing to show says %j", (status, props) => {
    const list = favoritesList([]);
    const view = render(
      <FavoritesItemGrid
        {...list.props}
        {...props}
        columns={3}
        rowHeight={136}
      />,
    );

    expect(
      view.container.querySelector(".mini-app-item-grid-status")?.textContent,
    ).toBe(status);
  });

  test("FavoritesItemGrid links an empty list to Explorer", () => {
    const list = favoritesList([]);
    const view = render(
      <FavoritesItemGrid {...list.props} columns={3} rowHeight={136} />,
    );

    const link = view.getByRole("button", {
      name: FAVORITES_LABELS.emptyListLink,
    });
    expect(link.closest(".mini-app-item-grid-status")?.textContent).toBe(
      `${FAVORITES_LABELS.emptyListBeforeLink}${FAVORITES_LABELS.emptyListLink}${FAVORITES_LABELS.emptyListAfterLink}`,
    );
    fireEvent.click(link);
    expect(list.onOpenExplorer).toHaveBeenCalledTimes(1);
  });

  test("FavoritesContextMenu shows Open containing folder only for documents and removes favorites", () => {
    const foldersOpened: string[] = [];
    const removed: ContainerItemRow[] = [];
    const onClose = mock();
    const openMenu = (row: ContainerItemRow) =>
      render(
        <FavoritesContextMenu
          onClose={onClose}
          onOpenContainingFolder={(id) => foldersOpened.push(id)}
          onOpenItem={() => undefined}
          onRemoveFavorite={(removedRow) => removed.push(removedRow)}
          position={{ x: 10, y: 20 }}
          row={row}
        />,
      );

    const docView = openMenu(NOTE_ROW);

    expect(
      docView.getAllByRole("button").map((button) => button.textContent),
    ).toEqual([
      FAVORITES_LABELS.openInExplorerAction,
      FAVORITES_LABELS.openContainingFolderAction,
      FAVORITES_LABELS.removeFromFavoritesAction,
    ]);

    fireEvent.click(
      docView.getByRole("button", {
        name: FAVORITES_LABELS.openContainingFolderAction,
      }),
    );
    expect(foldersOpened).toEqual(["folder-work"]);
    expect(onClose).toHaveBeenCalledTimes(1);
    docView.unmount();

    const folderView = openMenu(FOLDER_ROW);

    expect(
      folderView.getAllByRole("button").map((button) => button.textContent),
    ).toEqual([
      FAVORITES_LABELS.openInExplorerAction,
      FAVORITES_LABELS.removeFromFavoritesAction,
    ]);

    fireEvent.click(
      folderView.getByRole("button", {
        name: FAVORITES_LABELS.removeFromFavoritesAction,
      }),
    );
    expect(removed).toEqual([FOLDER_ROW]);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
