import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContainerItemRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS } from "../../shared/explorer-items/itemColumnIds";
import { FavoritesContextMenu } from "../context-menu/FavoritesContextMenu";
import { FAVORITES_LABELS } from "../labels";
import { FavoritesItemGrid } from "./FavoritesItemGrid";
import { FavoritesItemTable } from "./FavoritesItemTable";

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

describe("Favorites item views", () => {
  test("FavoritesItemTable renders rows and large-rows views with Explorer columns and activation", () => {
    const opened: ContainerItemRow[] = [];
    const menuOpened: ContainerItemRow[] = [];
    const sorted: string[] = [];

    const view = render(
      <FavoritesItemTable
        avatarUrlByLocalId={{}}
        compact={false}
        contextRowKey={null}
        currentSelfContactLocalId={null}
        currentSigningFingerprint={null}
        currentUserId={null}
        error={null}
        frame={null}
        frameRef={createRef()}
        hiddenColumns={new Set(DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS)}
        isLoading={false}
        onItemContextMenu={(_event, row) => menuOpened.push(row)}
        onOpenExplorer={() => undefined}
        onOpenItem={(row) => opened.push(row)}
        onSort={(key) => sorted.push(key)}
        online
        resetKey="name:asc:rows"
        rowHeight={36}
        rowOffset={0}
        rows={[FOLDER_ROW, NOTE_ROW]}
        sort={{ direction: "asc", key: "name" }}
        toggleColumn={() => undefined}
        totalCount={2}
        view="rows"
      />,
    );

    const frame = view.container.querySelector(".favorites-item-table-wrap");
    expect(frame?.getAttribute("data-item-view")).toBe("rows");
    expect(view.getByRole("button", { name: "Work" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Q4 Plan" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Work" }));
    fireEvent.click(view.getByRole("button", { name: "Q4 Plan" }));
    expect(opened).toEqual([FOLDER_ROW, NOTE_ROW]);

    fireEvent.click(view.getByRole("button", { name: "Actions for Work" }));
    expect(menuOpened).toEqual([FOLDER_ROW]);

    fireEvent.click(view.getByRole("button", { name: "Type" }));
    expect(sorted).toEqual(["type"]);

    view.rerender(
      <FavoritesItemTable
        avatarUrlByLocalId={{}}
        compact={false}
        contextRowKey={null}
        currentSelfContactLocalId={null}
        currentSigningFingerprint={null}
        currentUserId={null}
        error={null}
        frame={null}
        frameRef={createRef()}
        hiddenColumns={new Set(DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS)}
        isLoading={false}
        onItemContextMenu={(_event, row) => menuOpened.push(row)}
        onOpenExplorer={() => undefined}
        onOpenItem={(row) => opened.push(row)}
        onSort={(key) => sorted.push(key)}
        online
        resetKey="name:asc:rows"
        rowHeight={96}
        rowOffset={0}
        rows={[FOLDER_ROW, NOTE_ROW]}
        sort={{ direction: "asc", key: "name" }}
        toggleColumn={() => undefined}
        totalCount={2}
        view="large-rows"
      />,
    );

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
    const opened: ContainerItemRow[] = [];
    const menuOpened: ContainerItemRow[] = [];

    const view = render(
      <FavoritesItemGrid
        avatarUrlByLocalId={{}}
        columns={3}
        contextRowKey={null}
        currentSelfContactLocalId={null}
        currentSigningFingerprint={null}
        currentUserId={null}
        error={null}
        frame={null}
        frameRef={createRef()}
        isLoading={false}
        onItemContextMenu={(_event, row) => menuOpened.push(row)}
        onOpenExplorer={() => undefined}
        onOpenItem={(row) => opened.push(row)}
        onSort={() => undefined}
        resetKey="name:asc:grid"
        rowHeight={136}
        rowOffset={0}
        rows={[FOLDER_ROW, NOTE_ROW]}
        sort={{ direction: "asc", key: "name" }}
        totalCount={2}
      />,
    );

    const frame = view.container.querySelector(".favorites-item-grid-frame");
    expect(frame?.getAttribute("data-item-view")).toBe("grid");

    fireEvent.click(view.getByRole("button", { name: "Work" }));
    fireEvent.contextMenu(view.getByRole("button", { name: "Q4 Plan" }));
    expect(opened).toEqual([FOLDER_ROW]);
    expect(menuOpened).toEqual([NOTE_ROW]);
  });

  test("FavoritesItemGrid links an empty list to Explorer", () => {
    let explorerOpens = 0;

    const view = render(
      <FavoritesItemGrid
        avatarUrlByLocalId={{}}
        columns={3}
        contextRowKey={null}
        currentSelfContactLocalId={null}
        currentSigningFingerprint={null}
        currentUserId={null}
        error={null}
        frame={null}
        frameRef={createRef()}
        isLoading={false}
        onItemContextMenu={() => undefined}
        onOpenExplorer={() => {
          explorerOpens += 1;
        }}
        onOpenItem={() => undefined}
        onSort={() => undefined}
        resetKey="name:asc:grid"
        rowHeight={136}
        rowOffset={0}
        rows={[]}
        sort={{ direction: "asc", key: "name" }}
        totalCount={0}
      />,
    );

    const link = view.getByRole("button", {
      name: FAVORITES_LABELS.emptyListLink,
    });
    expect(link.closest(".mini-app-item-grid-status")?.textContent).toBe(
      `${FAVORITES_LABELS.emptyListBeforeLink}${FAVORITES_LABELS.emptyListLink}${FAVORITES_LABELS.emptyListAfterLink}`,
    );
    fireEvent.click(link);
    expect(explorerOpens).toBe(1);
  });

  test("FavoritesContextMenu shows Open containing folder only for documents and removes favorites", () => {
    const opened: ContainerItemRow[] = [];
    const foldersOpened: string[] = [];
    const removed: ContainerItemRow[] = [];
    let closedCount = 0;

    const docView = render(
      <FavoritesContextMenu
        onClose={() => {
          closedCount += 1;
        }}
        onOpenContainingFolder={(id) => foldersOpened.push(id)}
        onOpenItem={(row) => opened.push(row)}
        onRemoveFavorite={(row) => removed.push(row)}
        position={{ x: 10, y: 20 }}
        row={NOTE_ROW}
      />,
    );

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
    expect(closedCount).toBe(1);
    docView.unmount();

    const folderView = render(
      <FavoritesContextMenu
        onClose={() => {
          closedCount += 1;
        }}
        onOpenContainingFolder={(id) => foldersOpened.push(id)}
        onOpenItem={(row) => opened.push(row)}
        onRemoveFavorite={(row) => removed.push(row)}
        position={{ x: 10, y: 20 }}
        row={FOLDER_ROW}
      />,
    );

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
    expect(closedCount).toBe(2);
  });
});
