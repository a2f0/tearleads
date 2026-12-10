import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerItemRow,
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  MiniAppWindow,
  RoutedPane,
  useMiniAppRouteSegments,
  useRegisteredWindowSidebar,
  useWindowActions,
  useWindowSidebar,
  useWindowStateData,
  Window,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppNavigationTestProvider } from "../../../../../test/helpers/appNavigationTestProvider";
import {
  archiveRow,
  noteRow,
  renderContainerItemTable,
} from "../../../../../test/helpers/explorer/containerItemTableFixtures";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../../test/helpers/miniAppBusFixtures";
import {
  MiniAppBusProvider,
  useMiniAppBusActions,
} from "../../../shared/bus/bus";
import { EXPLORER_LABELS, getExplorerItemTableLabel } from "../../labels";
import { parseExplorerRouteSegments } from "../../routes";
import { ExplorerSidebarVirtualTree } from "../../sidebar/ExplorerSidebarRowViews";
import { ExplorerContainerItemTable } from "../container/ExplorerContainerItemTable";
import { useExplorerDetailAutoFocus } from "../useExplorerDetailAutoFocus";
import { ExplorerContainerItemGrid } from "./ExplorerContainerItemGrid";
import type { ExplorerItemListProps } from "./explorerItemList";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const rootNode: ContainerNode = {
  id: "root-container",
  kind: "container",
  name: "Root",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};
const archiveNode: ContainerNode = {
  id: "archive-container",
  kind: "container",
  name: "Archive",
  organizationId: "org-1",
  parentId: "root-container",
  syncState: syncedContainerDocumentObjectSyncState,
};

function makeNoteRow(localId: string, name: string): ContainerItemRow {
  return {
    containerId: "archive-container",
    createdAt: null,
    documentId: `${localId}-doc`,
    documentKind: "note",
    itemKind: "document",
    localId,
    name,
    syncState: syncedContainerDocumentObjectSyncState,
    updatedAt: null,
  };
}
const alphaDocRow = makeNoteRow("alpha-local", "Alpha Note");
const betaDocRow = makeNoteRow("beta-local", "Beta Note");
const SIDEBAR_ROWS = [
  {
    depth: 0,
    entry: { children: [{ children: [], node: archiveNode }], node: rootNode },
    isCollapsed: false,
    key: "container:root-container",
    kind: "container" as const,
  },
  {
    depth: 1,
    entry: { children: [], node: archiveNode },
    isCollapsed: false,
    key: "container:archive-container",
    kind: "container" as const,
  },
];

function createBaseItemListProps(
  overrides: Partial<ExplorerItemListProps>,
): ExplorerItemListProps {
  const rows = overrides.rows ?? [];
  return {
    avatarUrlByLocalId: {},
    contextTarget: null,
    currentSelfContactLocalId: null,
    currentSigningFingerprint: null,
    currentUserId: null,
    dragActive: false,
    dragDisabled: false,
    emptyLabel: EXPLORER_LABELS.itemTableEmpty,
    error: null,
    frameRef: () => {},
    handleDragEnter: () => {},
    handleDragLeave: () => {},
    handleDragOver: () => {},
    handleDrop: () => {},
    isImporting: false,
    isLoading: false,
    onBlankContextMenu: () => {},
    onItemContextMenu: () => {},
    onSort: () => {},
    online: true,
    rowHeight: 36,
    rowOffset: 0,
    rows,
    selectDocumentProjection: () => {},
    selectedNode: rootNode,
    setSelectedId: () => {},
    sort: { direction: "asc", key: "name" },
    totalCount: rows.length,
    ...overrides,
  };
}

function RenderedWindows() {
  const { windows } = useWindowStateData();
  return windows.map((windowEntry) => (
    <Window key={windowEntry.id} windowId={windowEntry.id} />
  ));
}

function RenderedMiniAppWindows() {
  const { windows } = useWindowStateData();
  return windows.map((windowEntry) => (
    <MiniAppWindow key={windowEntry.id} windowId={windowEntry.id} />
  ));
}

function createSearchFolderTrigger(label: string) {
  return function SearchFolderTrigger() {
    const { openMiniApp } = useMiniAppBusActions();
    return (
      <button
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            openMiniApp({
              appId: "explorer",
              message: {
                appId: "explorer",
                containerId: "archive-container",
                type: "focus-container-contents",
              },
              pathSegments: ["items", "archive-container"],
            });
          }
        }}
        type="button"
      >
        {label}
      </button>
    );
  };
}

function ExplorerMiniAppHarness() {
  const { setSidebar } = useWindowSidebar();
  const { isRouted, pathSegments, setPathSegments } =
    useMiniAppRouteSegments("explorer");
  const routeSelectedId = isRouted
    ? (parseExplorerRouteSegments(pathSegments).selectedId ?? null)
    : null;
  const [selectedId, setSelectedId] = useState<string>("root-container");

  useEffect(() => {
    if (routeSelectedId) {
      setSelectedId(routeSelectedId);
    }
  }, [routeSelectedId]);

  const selectContainer = useCallback(
    (id: string | null) => {
      if (!id) {
        return;
      }
      setSelectedId(id);
      if (isRouted) {
        setPathSegments(["items", id]);
      }
    },
    [isRouted, setPathSegments],
  );

  const autoFocus = useExplorerDetailAutoFocus({
    folderState: "available",
    inContainerView: true,
    selectedId,
  });

  const sidebar = useMemo(
    () => (
      <ExplorerSidebarVirtualTree
        activeContainerId={selectedId}
        allRows={SIDEBAR_ROWS}
        offset={0}
        onContextMenu={() => {}}
        onSelectContainer={selectContainer}
        onToggleCollapsed={() => {}}
        rows={SIDEBAR_ROWS}
        selectedId={selectedId}
        totalRows={SIDEBAR_ROWS.length}
      />
    ),
    [selectContainer, selectedId],
  );
  useRegisteredWindowSidebar({ setSidebar, sidebar });

  const rows =
    selectedId === "root-container"
      ? [archiveRow, noteRow]
      : [alphaDocRow, betaDocRow];
  const currentNode = selectedId === "root-container" ? rootNode : archiveNode;

  return (
    <div
      data-should-auto-focus-search={String(autoFocus.shouldAutoFocusSearch)}
    >
      <ExplorerContainerItemTable
        {...createBaseItemListProps({
          listAutoFocusOriginFocus: autoFocus.listAutoFocusOriginFocus,
          onAutoFocusListConsumed: autoFocus.onAutoFocusListConsumed,
          onOpenContainer: autoFocus.onOpenContainer,
          rows,
          selectedNode: currentNode,
          setSelectedId: selectContainer,
          shouldAutoFocusList: autoFocus.shouldAutoFocusList,
        })}
        compact={false}
        hiddenColumns={new Set()}
        key={selectedId}
        toggleColumn={() => {}}
        view="rows"
      />
    </div>
  );
}

test("clicking a subfolder row or grid tile triggers onOpenContainer", () => {
  const opened: string[] = [];
  const tableView = renderContainerItemTable({
    onOpenContainer: (id) => opened.push(id),
    rows: [archiveRow],
    setSelectedId: () => {},
    totalCount: 1,
  });

  fireEvent.click(tableView.getByRole("button", { name: "Archive" }));
  const typeCell = tableView.container.querySelectorAll(
    ".explorer-item-table-row .mini-app-table-cell",
  )[1];
  if (!typeCell) {
    throw new Error("Expected a second cell in the table row.");
  }
  fireEvent.click(typeCell);
  expect(opened).toEqual(["archive-container", "archive-container"]);
  tableView.unmount();

  const gridOpened: string[] = [];
  const gridView = render(
    <ExplorerContainerItemGrid
      {...createBaseItemListProps({
        onOpenContainer: (id) => gridOpened.push(id),
        rowHeight: 136,
        rows: [archiveRow],
      })}
      columns={2}
    />,
  );
  fireEvent.click(gridView.getByRole("button", { name: "Archive" }));
  expect(gridOpened).toEqual(["archive-container"]);
});

test("clicking into a folder with the mouse in Explorer activates arrow-key navigation and Shift+Tab/Tab pane glides", async () => {
  function ExplorerWindowHost() {
    const { create } = useWindowActions();
    useEffect(() => {
      create("Explorer", 0, 0, () => <ExplorerMiniAppHarness />);
    }, [create]);
    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <ExplorerWindowHost />
    </WindowStateProvider>,
  );

  // Even when focus sits in the left sidebar as the user clicks a subfolder row
  // cell in the right pane, focus moves to the opened folder's contents.
  const sidebarRoot = await view.findByRole("button", { name: "Root" });
  act(() => sidebarRoot.focus());

  const rootTable = await view.findByRole("table", {
    name: getExplorerItemTableLabel("Root"),
  });
  const archiveRowCell = rootTable.querySelectorAll(
    ".explorer-item-table-row .mini-app-table-cell",
  )[1];
  if (!archiveRowCell) {
    throw new Error("Expected Archive row cell.");
  }
  fireEvent.click(archiveRowCell);

  const alphaNote = await view.findByRole("button", { name: "Alpha Note" });
  const betaNote = view.getByRole("button", { name: "Beta Note" });
  await waitFor(() => {
    expect(document.activeElement).toBe(alphaNote);
  });

  fireEvent.keyDown(alphaNote, { key: "ArrowDown" });
  expect(document.activeElement).toBe(betaNote);
  fireEvent.keyDown(betaNote, { key: "ArrowUp" });
  expect(document.activeElement).toBe(alphaNote);

  const sidebarArchive = view.container.querySelector<HTMLElement>(
    '[data-keyboard-pane="sidebar"] [data-keyboard-item-key="container:archive-container"]',
  );
  // Windowed mode glides without wrapping forward Tab back into sidebar.
  expect(fireEvent.keyDown(alphaNote, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(alphaNote, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(sidebarArchive);
  expect(fireEvent.keyDown(sidebarArchive as HTMLElement, { key: "Tab" })).toBe(
    false,
  );
  expect(document.activeElement).toBe(alphaNote);
});

function createSearchAndExplorerApps(searchLabel: string) {
  const SearchTrigger = createSearchFolderTrigger(searchLabel);
  return {
    ...createMiniApps(EmptyMiniApp),
    explorer: {
      createComponent: () => ExplorerMiniAppHarness,
      title: "Explorer",
    },
    search: { createComponent: () => SearchTrigger, title: "Search" },
  };
}

test("opening a folder in Explorer from Search over the bus focuses folder contents in routed mode", async () => {
  window.history.replaceState(null, "", "/app/search");
  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{
          apps: createSearchAndExplorerApps("Archive Result"),
          homeAppId: "search",
        }}
        mode="routed"
      >
        <MiniAppBusProvider>
          <RoutedPane menuIcon={<span>M</span>} />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  const searchResult = await view.findByRole("button", {
    name: "Archive Result",
  });
  act(() => searchResult.focus());
  fireEvent.keyDown(searchResult, { key: "Enter" });

  const alphaNote = await view.findByRole("button", { name: "Alpha Note" });
  const betaNote = view.getByRole("button", { name: "Beta Note" });
  await waitFor(() => {
    expect(document.activeElement).toBe(alphaNote);
  });

  expect(
    view.container.querySelector('[data-should-auto-focus-search="true"]'),
  ).toBeNull();
  fireEvent.keyDown(alphaNote, { key: "ArrowDown" });
  expect(document.activeElement).toBe(betaNote);
});

test("opening a folder from Search in windowed mode moves focus from Search window to an already-open Explorer window", async () => {
  function OpenBothWindows() {
    const { openMiniApp } = useMiniAppBusActions();
    useEffect(() => {
      openMiniApp({ appId: "explorer", position: { x: 10, y: 10 } });
      openMiniApp({ appId: "search", position: { x: 40, y: 40 } });
    }, [openMiniApp]);
    return null;
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        defaultWindowEnabled={false}
        launcher={{
          apps: createSearchAndExplorerApps("Archive Window Result"),
          homeAppId: "explorer",
        }}
        mode="windowed"
      >
        <MiniAppBusProvider>
          <OpenBothWindows />
          <RenderedMiniAppWindows />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  await view.findByRole("table", { name: getExplorerItemTableLabel("Root") });
  const searchResult = await view.findByRole("button", {
    name: "Archive Window Result",
  });
  act(() => searchResult.focus());
  fireEvent.keyDown(searchResult, { key: "Enter" });

  const alphaNote = await view.findByRole("button", { name: "Alpha Note" });
  const betaNote = view.getByRole("button", { name: "Beta Note" });
  await waitFor(() => {
    expect(document.activeElement).toBe(alphaNote);
  });

  fireEvent.keyDown(alphaNote, { key: "ArrowDown" });
  expect(document.activeElement).toBe(betaNote);
});

test("hidden newly opened Explorer window waits for window focus before focusing folder contents", () => {
  const onConsumed = mock(() => {});

  function HiddenWindowHarness({ hidden }: { hidden: boolean }) {
    const [shouldAutoFocus, setShouldAutoFocus] = useState(true);
    return (
      <section
        aria-label="Explorer window"
        data-keyboard-pane-host="true"
        style={hidden ? { visibility: "hidden" } : undefined}
        tabIndex={-1}
      >
        <div data-keyboard-pane="content">
          <ExplorerContainerItemTable
            {...createBaseItemListProps({
              onAutoFocusListConsumed: () => {
                onConsumed();
                setShouldAutoFocus(false);
              },
              rows: [alphaDocRow, betaDocRow],
              selectedNode: archiveNode,
              shouldAutoFocusList: shouldAutoFocus,
            })}
            compact={false}
            hiddenColumns={new Set()}
            toggleColumn={() => {}}
            view="rows"
          />
        </div>
      </section>
    );
  }

  const view = render(<HiddenWindowHarness hidden />);
  const host = view.container.querySelector<HTMLElement>(
    '[data-keyboard-pane-host="true"]',
  );
  const alphaNote = view.container.querySelector<HTMLButtonElement>(
    '[data-document-local-id="alpha-local"]',
  );
  if (!host || !alphaNote) {
    throw new Error("Expected hidden window host and Alpha Note row.");
  }

  expect(document.activeElement).not.toBe(alphaNote);
  expect(onConsumed).toHaveBeenCalledTimes(0);

  view.rerender(<HiddenWindowHarness hidden={false} />);
  act(() => host.focus());

  expect(document.activeElement).toBe(alphaNote);
  expect(onConsumed).toHaveBeenCalledTimes(1);
});
