import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerItemRow,
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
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
import { useEffect, useMemo, useState } from "react";
import {
  archiveRow,
  noteRow,
  renderContainerItemTable,
} from "../../../../../test/helpers/explorer/containerItemTableFixtures";
import { EXPLORER_LABELS, getExplorerItemTableLabel } from "../../labels";
import { ExplorerSidebarVirtualTree } from "../../sidebar/ExplorerSidebarRowViews";
import { ExplorerContainerItemTable } from "../container/ExplorerContainerItemTable";
import { ExplorerContainerItemGrid } from "./ExplorerContainerItemGrid";

afterEach(cleanup);

const docsRow: ContainerItemRow = {
  createdAt: null,
  id: "docs-container",
  itemKind: "container",
  name: "Docs",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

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

function RenderedWindows() {
  const { windows } = useWindowStateData();
  return windows.map((window) => (
    <Window key={window.id} windowId={window.id} />
  ));
}

test("container item table navigates items with arrows, opens with Enter, triggers context menu, and keeps kebabs out of Tab order", () => {
  const openedContainers: Array<string | null> = [];
  const keyboardOpenedContainers = mock((_containerId: string) => {});
  const openedDocuments: Array<[string, string]> = [];
  const contextItems: string[] = [];

  const view = renderContainerItemTable({
    onItemContextMenu: (event, row) => {
      event.preventDefault();
      contextItems.push(row.itemKind === "container" ? row.id : row.localId);
    },
    onKeyboardOpenContainer: keyboardOpenedContainers,
    rows: [archiveRow, noteRow, docsRow],
    selectDocumentProjection: (docId, containerId) =>
      openedDocuments.push([docId, containerId]),
    setSelectedId: (id) => openedContainers.push(id),
    totalCount: 3,
  });

  const archiveButton = view.getByRole("button", { name: "Archive" });
  const noteButton = view.getByRole("button", { name: "Note" });
  const docsButton = view.getByRole("button", { name: "Docs" });
  const kebabButton = view.getByRole("button", {
    name: `${EXPLORER_LABELS.itemActionsButtonPrefix} Archive`,
  });

  // Single roving Tab stop; kebab is excluded from Tab.
  expect(archiveButton.tabIndex).toBe(0);
  expect(noteButton.tabIndex).toBe(-1);
  expect(docsButton.tabIndex).toBe(-1);
  expect(kebabButton.tabIndex).toBe(-1);

  act(() => {
    archiveButton.focus();
  });
  fireEvent.keyDown(archiveButton, { key: "ArrowDown" });
  expect(document.activeElement).toBe(noteButton);
  expect(noteButton.tabIndex).toBe(0);
  expect(archiveButton.tabIndex).toBe(-1);

  // Enter opens the highlighted document once.
  fireEvent.keyDown(noteButton, { key: "Enter" });
  expect(openedDocuments).toEqual([["note-local", "root-container"]]);

  // ArrowDown moves to Docs; Enter opens the subfolder and signals keyboard open.
  fireEvent.keyDown(noteButton, { key: "ArrowDown" });
  expect(document.activeElement).toBe(docsButton);
  fireEvent.keyDown(docsButton, { key: "Enter" });
  expect(openedContainers).toEqual(["docs-container"]);
  expect(keyboardOpenedContainers.mock.calls).toEqual([["docs-container"]]);

  // Shift+F10 and Alt+Enter open the highlighted item's context menu.
  fireEvent.keyDown(docsButton, { key: "F10", shiftKey: true });
  fireEvent.keyDown(docsButton, { altKey: true, key: "Enter" });
  expect(contextItems).toEqual(["docs-container", "docs-container"]);
});

test("Explorer window lets the user Tab from left sidebar into right item table, arrow down, press Enter to open, and Tab back", async () => {
  const openedDocuments: Array<[string, string]> = [];

  function ExplorerWindowHarness() {
    const { create } = useWindowActions();

    useEffect(() => {
      function ExplorerPaneApp() {
        const { setSidebar } = useWindowSidebar();
        const [selectedId, setSelectedId] = useState("root-container");
        const [autoFocusContainerId, setAutoFocusContainerId] = useState<
          string | null
        >(null);

        const sidebarRows = useMemo(
          () => [
            {
              depth: 0,
              entry: {
                children: [{ children: [], node: archiveNode }],
                node: rootNode,
              },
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
          ],
          [],
        );

        const sidebar = useMemo(
          () => (
            <ExplorerSidebarVirtualTree
              activeContainerId={selectedId}
              allRows={sidebarRows}
              offset={0}
              onContextMenu={() => {}}
              onSelectContainer={setSelectedId}
              onToggleCollapsed={() => {}}
              rows={sidebarRows}
              selectedId={selectedId}
              totalRows={sidebarRows.length}
            />
          ),
          [selectedId, sidebarRows],
        );
        useRegisteredWindowSidebar({ setSidebar, sidebar });

        const rows =
          selectedId === "root-container" ? [archiveRow, noteRow] : [docsRow];
        const currentNode =
          selectedId === "root-container" ? rootNode : archiveNode;

        return (
          <ExplorerContainerItemTable
            avatarUrlByLocalId={{}}
            compact={false}
            contextTarget={null}
            currentSelfContactLocalId={null}
            currentSigningFingerprint={null}
            currentUserId={null}
            dragActive={false}
            dragDisabled={false}
            emptyLabel={EXPLORER_LABELS.itemTableEmpty}
            error={null}
            frameRef={() => {}}
            handleDragEnter={() => {}}
            handleDragLeave={() => {}}
            handleDragOver={() => {}}
            handleDrop={() => {}}
            hiddenColumns={new Set()}
            isImporting={false}
            isLoading={false}
            key={selectedId}
            onAutoFocusListConsumed={() => setAutoFocusContainerId(null)}
            onBlankContextMenu={() => {}}
            onItemContextMenu={() => {}}
            onKeyboardOpenContainer={(containerId) =>
              setAutoFocusContainerId(containerId)
            }
            onSort={() => {}}
            online
            rowHeight={36}
            rowOffset={0}
            rows={rows}
            selectDocumentProjection={(docId, containerId) =>
              openedDocuments.push([docId, containerId])
            }
            selectedNode={currentNode}
            setSelectedId={(id) => {
              if (id) setSelectedId(id);
            }}
            shouldAutoFocusList={autoFocusContainerId === selectedId}
            sort={{ direction: "asc", key: "name" }}
            toggleColumn={() => {}}
            totalCount={rows.length}
            view="rows"
          />
        );
      }

      create("Explorer", 0, 0, ExplorerPaneApp);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <ExplorerWindowHarness />
    </WindowStateProvider>,
  );

  const sidebarRoot = await view.findByRole("button", { name: "Root" });
  const rightTable = await view.findByRole("table", {
    name: getExplorerItemTableLabel("Root"),
  });
  const rightArchive = Array.from(
    rightTable.querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent?.trim() === "Archive");
  const rightNote = Array.from(
    rightTable.querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent?.trim() === "Note");
  if (!rightArchive || !rightNote) {
    throw new Error("Expected Archive and Note buttons in right pane table.");
  }

  // Focus left sidebar Root -> Tab jumps straight to Archive row in right pane.
  act(() => {
    sidebarRoot.focus();
  });
  fireEvent.keyDown(sidebarRoot, { key: "Tab" });
  expect(document.activeElement).toBe(rightArchive);

  // ArrowDown moves to Note -> Enter opens Note.
  fireEvent.keyDown(rightArchive, { key: "ArrowDown" });
  expect(document.activeElement).toBe(rightNote);
  fireEvent.keyDown(rightNote, { key: "Enter" });
  expect(openedDocuments).toEqual([["note-local", "root-container"]]);

  // ArrowUp back to Archive -> Enter drills into Archive folder and focuses its first item (Docs).
  fireEvent.keyDown(rightNote, { key: "ArrowUp" });
  expect(document.activeElement).toBe(rightArchive);
  fireEvent.keyDown(rightArchive, { key: "Enter" });

  const docsInArchive = await view.findByRole("button", { name: "Docs" });
  await waitFor(() => {
    expect(document.activeElement).toBe(docsInArchive);
  });

  // Shift+Tab from Docs jumps cleanly back to the sidebar's active Archive folder.
  fireEvent.keyDown(docsInArchive, { key: "Tab", shiftKey: true });
  const sidebarArchive = view.container.querySelector<HTMLElement>(
    '[data-keyboard-pane="sidebar"] [data-keyboard-item-key="container:archive-container"]',
  );
  expect(document.activeElement).toBe(sidebarArchive);
});

test("container item grid navigates in 2D and opens highlighted tile on Enter", () => {
  const openedDocuments: Array<[string, string]> = [];
  const contextItems: string[] = [];

  const view = render(
    <ExplorerContainerItemGrid
      avatarUrlByLocalId={{}}
      columns={2}
      contextTarget={null}
      currentSelfContactLocalId={null}
      currentSigningFingerprint={null}
      currentUserId={null}
      dragActive={false}
      dragDisabled={false}
      emptyLabel={EXPLORER_LABELS.itemTableEmpty}
      error={null}
      frameRef={() => {}}
      handleDragEnter={() => {}}
      handleDragLeave={() => {}}
      handleDragOver={() => {}}
      handleDrop={() => {}}
      isImporting={false}
      isLoading={false}
      onBlankContextMenu={() => {}}
      onItemContextMenu={(event, row) => {
        event.preventDefault();
        contextItems.push(row.itemKind === "container" ? row.id : row.localId);
      }}
      onSort={() => {}}
      online
      rowHeight={136}
      rowOffset={0}
      rows={[archiveRow, noteRow, docsRow]}
      selectDocumentProjection={(docId, containerId) =>
        openedDocuments.push([docId, containerId])
      }
      selectedNode={rootNode}
      setSelectedId={() => {}}
      sort={{ direction: "asc", key: "name" }}
      totalCount={3}
    />,
  );

  const archiveTile = view.getByRole("button", { name: "Archive" });
  const noteTile = view.getByRole("button", { name: "Note" });
  const docsTile = view.getByRole("button", { name: "Docs" });

  expect(archiveTile.tabIndex).toBe(0);
  expect(noteTile.tabIndex).toBe(-1);
  expect(docsTile.tabIndex).toBe(-1);

  act(() => {
    archiveTile.focus();
  });
  fireEvent.keyDown(archiveTile, { key: "ArrowRight" });
  expect(document.activeElement).toBe(noteTile);

  fireEvent.keyDown(noteTile, { key: "Enter" });
  expect(openedDocuments).toEqual([["note-local", "root-container"]]);

  fireEvent.keyDown(noteTile, { key: "ArrowLeft" });
  fireEvent.keyDown(archiveTile, { key: "ArrowDown" });
  expect(document.activeElement).toBe(docsTile);

  fireEvent.keyDown(docsTile, { key: "F10", shiftKey: true });
  expect(contextItems).toEqual(["docs-container"]);
});

test("container item grid auto-focuses tile 0 once after loading finishes and does not steal focus on later re-renders", async () => {
  function AutoFocusGridHarness() {
    const [loading, setLoading] = useState(true);
    const [shouldAutoFocus, setShouldAutoFocus] = useState(true);
    const [tick, setTick] = useState(0);

    return (
      <div>
        <button onClick={() => setLoading(false)} type="button">
          Finish loading
        </button>
        <button onClick={() => setTick((n) => n + 1)} type="button">
          Rerender ({tick})
        </button>
        <ExplorerContainerItemGrid
          avatarUrlByLocalId={{}}
          columns={2}
          contextTarget={null}
          currentSelfContactLocalId={null}
          currentSigningFingerprint={null}
          currentUserId={null}
          dragActive={false}
          dragDisabled={false}
          emptyLabel={EXPLORER_LABELS.itemTableEmpty}
          error={null}
          frameRef={() => {}}
          handleDragEnter={() => {}}
          handleDragLeave={() => {}}
          handleDragOver={() => {}}
          handleDrop={() => {}}
          isImporting={false}
          isLoading={loading}
          onAutoFocusListConsumed={() => setShouldAutoFocus(false)}
          onBlankContextMenu={() => {}}
          onItemContextMenu={() => {}}
          onSort={() => {}}
          online
          rowHeight={136}
          rowOffset={0}
          rows={loading ? [] : [archiveRow, noteRow, docsRow]}
          selectDocumentProjection={() => {}}
          selectedNode={rootNode}
          setSelectedId={() => {}}
          shouldAutoFocusList={shouldAutoFocus}
          sort={{ direction: "asc", key: "name" }}
          totalCount={loading ? 0 : 3}
        />
      </div>
    );
  }

  const view = render(<AutoFocusGridHarness />);
  fireEvent.click(view.getByRole("button", { name: "Finish loading" }));

  const archiveTile = await view.findByRole("button", { name: "Archive" });
  const noteTile = view.getByRole("button", { name: "Note" });
  await waitFor(() => {
    expect(document.activeElement).toBe(archiveTile);
  });

  // Move to Note and trigger an unrelated parent re-render: focus must stay on
  // Note instead of snapping back to Archive.
  fireEvent.keyDown(archiveTile, { key: "ArrowRight" });
  expect(document.activeElement).toBe(noteTile);
  fireEvent.click(view.getByRole("button", { name: "Rerender (0)" }));
  noteTile.focus();
  fireEvent.click(view.getByRole("button", { name: "Rerender (1)" }));
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Rerender (2)" })).toBeTruthy();
  });
  expect(document.activeElement).not.toBe(archiveTile);
});

test("container auto-focus aborts if focus moved to the sidebar while loading", async () => {
  function ControlledHarness() {
    const [loading, setLoading] = useState(true);
    const [shouldAutoFocus, setShouldAutoFocus] = useState(true);
    const [frame, setFrame] = useState<HTMLDivElement | null>(null);
    return (
      <div>
        <div data-keyboard-pane="sidebar">
          <button onClick={() => setLoading(false)} type="button">
            Sidebar Folder
          </button>
        </div>
        <div data-keyboard-pane="content">
          <ExplorerContainerItemGrid
            avatarUrlByLocalId={{}}
            columns={2}
            contextTarget={null}
            currentSelfContactLocalId={null}
            currentSigningFingerprint={null}
            currentUserId={null}
            dragActive={false}
            dragDisabled={false}
            emptyLabel={EXPLORER_LABELS.itemTableEmpty}
            error={null}
            frame={frame}
            frameRef={setFrame}
            handleDragEnter={() => {}}
            handleDragLeave={() => {}}
            handleDragOver={() => {}}
            handleDrop={() => {}}
            isImporting={false}
            isLoading={loading}
            onAutoFocusListConsumed={() => setShouldAutoFocus(false)}
            onBlankContextMenu={() => {}}
            onItemContextMenu={() => {}}
            onSort={() => {}}
            online
            rowHeight={136}
            rowOffset={0}
            rows={loading ? [] : [archiveRow]}
            selectDocumentProjection={() => {}}
            selectedNode={rootNode}
            setSelectedId={() => {}}
            shouldAutoFocusList={shouldAutoFocus}
            sort={{ direction: "asc", key: "name" }}
            totalCount={loading ? 0 : 1}
          />
        </div>
      </div>
    );
  }

  const view = render(<ControlledHarness />);
  const sidebarFolder = view.getByRole("button", { name: "Sidebar Folder" });
  sidebarFolder.focus();
  fireEvent.click(sidebarFolder);
  await view.findByRole("button", { name: "Archive" });
  expect(document.activeElement).toBe(sidebarFolder);
});
