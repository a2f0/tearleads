import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useMemo } from "react";
import {
  forceMobileRoutedTier,
  forceTabletRoutedTier,
  renderRoutedPane,
} from "../routed/routedPane.testUtils";
import { Window } from "../window/Window";
import {
  useWindowBackAction,
  useWindowTitleBarAction,
} from "../window/WindowMenuContext";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "../window/WindowSidebarContext";
import {
  useWindowActions,
  useWindowStateData,
  WindowStateProvider,
} from "../window/WindowStateProvider";
import {
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_ITEM_ATTR,
  KEYBOARD_PANE_PRIMARY_ATTR,
} from "./paneNavigation";

afterEach(cleanup);

function RenderedWindows() {
  const { windows } = useWindowStateData();
  return windows.map((window) => (
    <Window key={window.id} windowId={window.id} />
  ));
}

function TwoPaneWindowHarness({
  includeHeaderAction = false,
  includeInlineRowAction = false,
  includeSearch = false,
  includeSecondPrimaryTable = false,
  includeTrailingAction = false,
  onBack,
  showDialog = false,
}: {
  includeHeaderAction?: boolean;
  includeInlineRowAction?: boolean;
  includeSearch?: boolean;
  includeSecondPrimaryTable?: boolean;
  includeTrailingAction?: boolean;
  onBack?: () => void;
  showDialog?: boolean;
}) {
  const { create } = useWindowActions();

  useEffect(() => {
    function TwoPaneApp() {
      const { setSidebar } = useWindowSidebar();
      const backAction = useMemo(
        () => (onBack ? { label: "Back", onClick: onBack } : null),
        [],
      );
      useWindowBackAction(backAction);

      const sidebar = useMemo(
        () => (
          <div
            {...{
              [KEYBOARD_COMPOSITE_ATTR]: "true",
              [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
            }}
          >
            <button
              {...{ [KEYBOARD_ITEM_ATTR]: "folder-a" }}
              tabIndex={0}
              type="button"
            >
              Folder A
            </button>
            <button
              {...{ [KEYBOARD_ITEM_ATTR]: "folder-b" }}
              tabIndex={-1}
              type="button"
            >
              Folder B
            </button>
          </div>
        ),
        [],
      );
      useRegisteredWindowSidebar({ setSidebar, sidebar });

      return (
        <div>
          {includeHeaderAction ? (
            <button type="button">Folder Actions</button>
          ) : null}
          {includeSearch ? (
            <div>
              <input aria-label="Filter items" type="search" />
              <select aria-label="Kind filter">
                <option value="all">All</option>
              </select>
            </div>
          ) : null}
          <table
            {...{
              [KEYBOARD_COMPOSITE_ATTR]: "true",
              [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
            }}
          >
            <thead>
              <tr>
                <th>
                  <button type="button">Sort Name</button>
                  <hr
                    aria-label="Resize column"
                    aria-orientation="vertical"
                    tabIndex={0}
                  />
                </th>
                <th>
                  <button aria-label="Choose columns" type="button">
                    Cols
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <button
                    {...{ [KEYBOARD_ITEM_ATTR]: "item-1" }}
                    tabIndex={0}
                    type="button"
                  >
                    Item 1
                  </button>
                </td>
                {includeInlineRowAction ? (
                  <td>
                    <button type="button">Revoke</button>
                  </td>
                ) : null}
              </tr>
              <tr>
                <td>
                  <button
                    {...{ [KEYBOARD_ITEM_ATTR]: "item-2" }}
                    tabIndex={-1}
                    type="button"
                  >
                    Item 2
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          {includeSecondPrimaryTable ? (
            <table
              {...{
                [KEYBOARD_COMPOSITE_ATTR]: "true",
                [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
              }}
            >
              <thead>
                <tr>
                  <th>
                    <button type="button">Sort Second</button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <button
                      {...{ [KEYBOARD_ITEM_ATTR]: "second-1" }}
                      tabIndex={0}
                      type="button"
                    >
                      Second Table Row 1
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          ) : null}
          {includeTrailingAction ? (
            <button type="button">Load more</button>
          ) : null}
          {showDialog ? (
            <div aria-label="Confirm" role="dialog">
              <button type="button">Dialog OK</button>
            </div>
          ) : null}
        </div>
      );
    }

    create("Explorer", 0, 0, TwoPaneApp);
  }, [
    create,
    includeHeaderAction,
    includeInlineRowAction,
    includeSearch,
    includeSecondPrimaryTable,
    includeTrailingAction,
    onBack,
    showDialog,
  ]);

  return <RenderedWindows />;
}

test("Tab and Shift+Tab toggle directly between sidebar and content primary item without escaping to chrome", async () => {
  const view = render(
    <WindowStateProvider>
      <TwoPaneWindowHarness />
    </WindowStateProvider>,
  );

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const item1 = await view.findByRole("button", { name: "Item 1" });
  const windowEl = view.getByRole("region", { name: "Explorer" });

  // Tab from focused window root lands directly in the sidebar primary item.
  windowEl.focus();
  expect(fireEvent.keyDown(windowEl, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  // Tab from sidebar jumps straight to content item 1, skipping resize handle,
  // sort header, column resize handle, and column gear.
  expect(fireEvent.keyDown(folderA, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  // Forward Tab from content item 1 toggles straight back to sidebar Folder A
  // instead of escaping to footers, taskbars, or window chrome.
  expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  // Shift+Tab from sidebar Folder A toggles straight to content item 1 instead
  // of backing out into the window toolbar or menu bar.
  expect(fireEvent.keyDown(folderA, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(item1);

  // Shift+Tab from content item 1 toggles cleanly back to Folder A.
  expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(folderA);
});

test("Tab and Shift+Tab toggle between primary composites while preserving non-primary content controls and header traversal", async () => {
  const view = render(
    <WindowStateProvider>
      <TwoPaneWindowHarness
        includeHeaderAction
        includeInlineRowAction
        includeSearch
        includeSecondPrimaryTable
        includeTrailingAction
      />
    </WindowStateProvider>,
  );

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const headerAction = await view.findByRole("button", {
    name: "Folder Actions",
  });
  const search = await view.findByRole("searchbox", { name: "Filter items" });
  const kindFilter = await view.findByRole("combobox", { name: "Kind filter" });
  const item1 = await view.findByRole("button", { name: "Item 1" });
  const sortName = await view.findByRole("button", { name: "Sort Name" });
  const revoke = await view.findByRole("button", { name: "Revoke" });
  const loadMore = await view.findByRole("button", { name: "Load more" });

  // From sidebar primary composite, Tab and Shift+Tab toggle directly to
  // content primary Item 1 (skipping header controls, search, and thead).
  folderA.focus();
  expect(fireEvent.keyDown(folderA, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  folderA.focus();
  expect(fireEvent.keyDown(folderA, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(item1);

  // From content primary Item 1, Tab and Shift+Tab toggle directly back to
  // sidebar Folder A.
  expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  item1.focus();
  expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  // Non-primary content controls (header action, search, select, inline row
  // button outside roving item, trailing action) keep normal Tab traversal.
  headerAction.focus();
  expect(fireEvent.keyDown(headerAction, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(headerAction, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(folderA);

  search.focus();
  expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(search, { key: "Tab", shiftKey: true })).toBe(true);

  kindFilter.focus();
  expect(fireEvent.keyDown(kindFilter, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  revoke.focus();
  expect(fireEvent.keyDown(revoke, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Second Table Row 1" }),
  );

  loadMore.focus();
  expect(fireEvent.keyDown(loadMore, { key: "Tab" })).toBe(true);

  // Table header controls entered via Alt+ArrowUp keep native Tab traversal.
  sortName.focus();
  expect(fireEvent.keyDown(sortName, { key: "Tab" })).toBe(true);
});

test("F6 cycles panes even from editable fields, and Alt+ArrowLeft invokes back only outside editors", async () => {
  const onBack = mock(() => {});
  const view = render(
    <WindowStateProvider>
      <TwoPaneWindowHarness includeSearch onBack={onBack} />
    </WindowStateProvider>,
  );

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const search = await view.findByRole("searchbox", { name: "Filter items" });
  const item1 = await view.findByRole("button", { name: "Item 1" });

  // Inside search box: Alt+ArrowLeft is left to text navigation.
  search.focus();
  expect(fireEvent.keyDown(search, { altKey: true, key: "ArrowLeft" })).toBe(
    true,
  );
  expect(onBack).not.toHaveBeenCalled();

  // F6 escapes the editable field into the sidebar, then F6 cycles to content.
  expect(fireEvent.keyDown(search, { key: "F6" })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  expect(fireEvent.keyDown(folderA, { key: "F6" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  // Outside editable fields: Alt+ArrowLeft triggers window Back action.
  expect(fireEvent.keyDown(item1, { altKey: true, key: "ArrowLeft" })).toBe(
    false,
  );
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("modal dialogs inside a window isolate Tab, F6, and Alt+ArrowLeft from pane navigation", async () => {
  const onBack = mock(() => {});
  const view = render(
    <WindowStateProvider>
      <TwoPaneWindowHarness onBack={onBack} showDialog />
    </WindowStateProvider>,
  );

  const dialogOk = await view.findByRole("button", { name: "Dialog OK" });
  dialogOk.focus();

  expect(fireEvent.keyDown(dialogOk, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(dialogOk, { key: "F6" })).toBe(true);
  expect(fireEvent.keyDown(dialogOk, { altKey: true, key: "ArrowLeft" })).toBe(
    true,
  );
  expect(onBack).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(dialogOk);
});

test("WindowToolBar applies roving toolbar navigation across registered window actions", async () => {
  function ToolbarWindowHarness() {
    const { create } = useWindowActions();
    useEffect(() => {
      function ToolbarApp() {
        const back = useMemo(() => ({ label: "Back", onClick: () => {} }), []);
        const actionA = useMemo(
          () => ({
            icon: <span aria-hidden>a</span>,
            id: "action-a",
            label: "Action A",
            onClick: () => {},
          }),
          [],
        );
        const actionB = useMemo(
          () => ({
            icon: <span aria-hidden>b</span>,
            id: "action-b",
            label: "Action B",
            onClick: () => {},
          }),
          [],
        );
        useWindowBackAction(back);
        useWindowTitleBarAction(actionA);
        useWindowTitleBarAction(actionB);
        return <div>Body</div>;
      }
      create("Tools", 0, 0, ToolbarApp);
    }, [create]);
    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <ToolbarWindowHarness />
    </WindowStateProvider>,
  );

  const backButton = await view.findByRole("button", { name: "Back" });
  const actionA = await view.findByRole("button", { name: "Action A" });
  const actionB = await view.findByRole("button", { name: "Action B" });

  await waitFor(() => {
    expect(backButton.tabIndex).toBe(0);
    expect(actionA.tabIndex).toBe(-1);
    expect(actionB.tabIndex).toBe(-1);
  });

  backButton.focus();
  fireEvent.keyDown(backButton, { key: "ArrowRight" });
  expect(document.activeElement).toBe(actionA);
  fireEvent.keyDown(actionA, { key: "ArrowRight" });
  expect(document.activeElement).toBe(actionB);
});

test("RoutedPaneNav supports arrow navigation in tablet rail and mobile launcher grid", () => {
  const restoreTablet = forceTabletRoutedTier();
  let tabletView: ReturnType<typeof renderRoutedPane> | undefined;
  try {
    tabletView = renderRoutedPane();
    fireEvent.click(
      tabletView.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorer = tabletView.getByRole("link", { name: "Explorer" });
    const contacts = tabletView.getByRole("link", { name: "Contacts" });
    explorer.focus();
    fireEvent.keyDown(explorer, { key: "ArrowDown" });
    expect(document.activeElement).toBe(contacts);
    fireEvent.keyDown(contacts, { key: "Home" });
    expect(document.activeElement).toBe(explorer);
  } finally {
    tabletView?.unmount();
    restoreTablet();
  }

  const restoreMobile = forceMobileRoutedTier();
  let mobileView: ReturnType<typeof renderRoutedPane> | undefined;
  try {
    mobileView = renderRoutedPane();
    fireEvent.click(mobileView.getByRole("button", { name: "Menu" }));
    const tiles = mobileView.container.querySelectorAll<HTMLElement>(
      "a.routed-pane-sheet-tile",
    );
    const firstTile = tiles[0];
    const secondTile = tiles[1];
    const thirdTile = tiles[2];
    if (!firstTile || !secondTile) {
      throw new Error("Expected at least two mobile launcher tiles.");
    }
    firstTile.focus();
    fireEvent.keyDown(firstTile, { key: "ArrowRight" });
    expect(document.activeElement).toBe(secondTile);
    fireEvent.keyDown(secondTile, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(firstTile);
    if (thirdTile) {
      // Two-column mobile grid: ArrowDown steps by 2 columns to tile index 2.
      fireEvent.keyDown(firstTile, { key: "ArrowDown" });
      expect(document.activeElement).toBe(thirdTile);
      fireEvent.keyDown(thirdTile, { key: "ArrowUp" });
      expect(document.activeElement).toBe(firstTile);
    }
  } finally {
    mobileView?.unmount();
    restoreMobile();
  }
});
