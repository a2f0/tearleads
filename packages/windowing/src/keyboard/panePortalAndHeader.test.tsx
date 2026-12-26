import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import { useMemo, useState } from "react";
import { Menu } from "../menu/Menu";
import { MenuItem } from "../menu/MenuItem";
import {
  createLauncherWithOverrides,
  renderTieredRoutedPane,
} from "../routed/routedPane.testUtils";
import { renderSingleWindow } from "../window/desktop.testUtils";
import { useWindowBackAction } from "../window/WindowMenuContext";
import { PrimaryComposite, usePrimarySidebar } from "./paneKeyboard.testUtils";
import {
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_COMPOSITE_HEADER_ATTR,
  KEYBOARD_ITEM_ATTR,
  KEYBOARD_PANE_PRIMARY_ATTR,
} from "./paneNavigation";

afterEach(cleanup);

const MENU_SIDEBAR = [{ key: "side-1", label: "Sidebar Item" }];
const GRID_SIDEBAR = [{ key: "folder-a", label: "Folder A" }];
const GRID_TILES = [{ key: "tile-1", label: "Tile 1" }];
const ROUTED_SIDEBAR = [{ key: "routed-side-1", label: "Routed Side 1" }];
const ROUTED_ITEMS = [{ key: "routed-item-1", label: "Routed Item 1" }];

test("portaled Menu inside a window isolates F6, Tab, and Alt+ArrowLeft from pane navigation", async () => {
  const onBack = mock(() => {});

  function AppWithMenu() {
    const [menuOpen, setMenuOpen] = useState(false);
    const backAction = useMemo(() => ({ label: "Back", onClick: onBack }), []);
    useWindowBackAction(backAction);
    usePrimarySidebar(MENU_SIDEBAR);

    return (
      <div>
        <button type="button" onClick={() => setMenuOpen(true)}>
          Content Action
        </button>
        {menuOpen ? (
          <Menu onClose={() => setMenuOpen(false)} position={{ x: 10, y: 10 }}>
            <MenuItem label="Rename" onClick={() => {}} />
          </Menu>
        ) : null}
      </div>
    );
  }

  const view = renderSingleWindow("Explorer", AppWithMenu);

  const contentAction = await view.findByRole("button", {
    name: "Content Action",
  });
  contentAction.focus();
  fireEvent.click(contentAction);

  const renameButton = await view.findByRole("button", { name: "Rename" });
  renameButton.focus();

  // F6 and Alt+ArrowLeft inside the portaled Menu must NOT leak through React
  // portal bubbling to Window's pane navigation or Back handler.
  expect(fireEvent.keyDown(renameButton, { key: "F6" })).toBe(true);
  expect(document.activeElement).toBe(renameButton);
  expect(
    fireEvent.keyDown(renameButton, { altKey: true, key: "ArrowLeft" }),
  ).toBe(true);
  expect(onBack).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(renameButton);

  // Tab is also ignored by Window's pane handler (left to Menu's own leaveMenu,
  // which returns focus to the trigger and lets Tab move on natively).
  expect(fireEvent.keyDown(renameButton, { key: "Tab" })).toBe(true);
  expect(document.activeElement).toBe(contentAction);
  expect(onBack).not.toHaveBeenCalled();
});

test("two-pane grid Tab skips grid header chrome while Alt+ArrowUp reaches grid header", async () => {
  function GridApp() {
    usePrimarySidebar(GRID_SIDEBAR);

    return (
      <div>
        <input aria-label="Search grid" type="search" />
        <div {...{ [KEYBOARD_COMPOSITE_HEADER_ATTR]: "true" }}>
          <button type="button">Sort: Name</button>
        </div>
        <PrimaryComposite items={GRID_TILES} />
      </div>
    );
  }

  const view = renderSingleWindow("Grid", GridApp);

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const search = await view.findByRole("searchbox", { name: "Search grid" });
  const tile1 = await view.findByRole("button", { name: "Tile 1" });

  // Tab from sidebar jumps straight to primary Tile 1.
  folderA.focus();
  expect(fireEvent.keyDown(folderA, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  // Shift+Tab from Tile 1 skips the sibling grid sort header straight to Search;
  // forward Tab from Tile 1 stays non-trapping in windowed mode.
  expect(fireEvent.keyDown(tile1, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(tile1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(search);

  // Tab from Search skips the sibling grid sort header straight back to Tile 1;
  // Shift+Tab from Search returns to Folder A.
  expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  search.focus();
  expect(fireEvent.keyDown(search, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  // Alt+ArrowUp reaches the skipped grid header sort button, Tab stays native
  // inside header chrome, and Escape returns focus back to Tile 1.
  tile1.focus();
  const sortButton = view.getByRole("button", { name: "Sort: Name" });
  expect(fireEvent.keyDown(tile1, { altKey: true, key: "ArrowUp" })).toBe(
    false,
  );
  expect(document.activeElement).toBe(sortButton);
  expect(fireEvent.keyDown(sortButton, { key: "Tab" })).toBe(true);

  expect(fireEvent.keyDown(sortButton, { key: "Escape" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  // Alt+Shift+ArrowLeft focuses the sidebar resize handle, and Tab/Shift+Tab
  // move cleanly back to content or sidebar.
  const resizer = view.getByRole("separator", { name: "Resize sidebar" });
  expect(
    fireEvent.keyDown(tile1, {
      altKey: true,
      key: "ArrowLeft",
      shiftKey: true,
    }),
  ).toBe(false);
  expect(document.activeElement).toBe(resizer);

  expect(fireEvent.keyDown(resizer, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  resizer.focus();
  expect(fireEvent.keyDown(resizer, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(folderA);
});

test("single-pane pointer-focused row kebabs and empty table frames preserve preceding controls and skip thead", async () => {
  function EdgeApp() {
    return (
      <div>
        <input aria-label="Leading filter" type="search" />
        <table
          {...{
            [KEYBOARD_COMPOSITE_ATTR]: "true",
            [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
          }}
        >
          <thead>
            <tr>
              <th>
                <button type="button">Sort Col</button>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <button
                  {...{ [KEYBOARD_ITEM_ATTR]: "row-1" }}
                  tabIndex={0}
                  type="button"
                >
                  Row 1
                </button>
                <button tabIndex={-1} type="button">
                  Row Kebab
                </button>
              </td>
            </tr>
          </tbody>
        </table>
        <div data-testid="empty-frame" tabIndex={-1}>
          <table {...{ [KEYBOARD_COMPOSITE_ATTR]: "true" }}>
            <thead>
              <tr>
                <th>
                  <button type="button">Empty Sort</button>
                </th>
              </tr>
            </thead>
            <tbody />
          </table>
        </div>
        <button type="button">After Empty</button>
      </div>
    );
  }

  const view = renderSingleWindow("Edge", EdgeApp);

  const filter = await view.findByRole("searchbox", { name: "Leading filter" });
  const kebab = view.getByRole("button", { name: "Row Kebab" });
  const emptyFrame = view.getByTestId("empty-frame");
  const afterEmpty = view.getByRole("button", { name: "After Empty" });

  // Shift+Tab from a pointer-focused tabIndex={-1} kebab visits Leading filter
  // rather than jumping all the way past it to the sidebar.
  kebab.focus();
  expect(fireEvent.keyDown(kebab, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(filter);

  // Forward Tab from an empty table frame skips its thead straight to After Empty.
  emptyFrame.focus();
  expect(fireEvent.keyDown(emptyFrame, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(afterEmpty);
});

test("RoutedPane with collapsed rail supports Tab/F6 pane navigation, Alt+ArrowLeft back, and non-trapping forward Tab", async () => {
  const onBack = mock(() => {});
  function RoutedTwoPaneApp() {
    const back = useMemo(() => ({ label: "Back", onClick: onBack }), []);
    useWindowBackAction(back);
    usePrimarySidebar(ROUTED_SIDEBAR);
    return <PrimaryComposite items={ROUTED_ITEMS} />;
  }

  const { restore, view } = renderTieredRoutedPane(
    "tablet",
    {},
    createLauncherWithOverrides({ explorer: RoutedTwoPaneApp }),
  );
  try {
    const sideButton = await view.findByRole("button", {
      name: "Routed Side 1",
    });
    const itemButton = await view.findByRole("button", {
      name: "Routed Item 1",
    });

    sideButton.focus();
    expect(fireEvent.keyDown(sideButton, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(itemButton);

    // F6 cycles back to sidebar, then forward to content.
    expect(fireEvent.keyDown(itemButton, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(sideButton);
    expect(fireEvent.keyDown(sideButton, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(itemButton);

    // Alt+ArrowLeft invokes registered back action.
    expect(
      fireEvent.keyDown(itemButton, { altKey: true, key: "ArrowLeft" }),
    ).toBe(false);
    expect(onBack).toHaveBeenCalledTimes(1);

    // With the navigation rail collapsed, forward Tab from content does NOT
    // wrap back to sidebar (non-trapping), while Shift+Tab returns to sidebar.
    expect(fireEvent.keyDown(itemButton, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(itemButton, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(sideButton);
    expect(fireEvent.keyDown(sideButton, { key: "Tab", shiftKey: true })).toBe(
      true,
    );
  } finally {
    restore();
  }
});

test("single-pane window Shift+Tab from first table item skips thead straight to window chrome", async () => {
  function TableOnlyApp() {
    return (
      <table
        {...{
          [KEYBOARD_COMPOSITE_ATTR]: "true",
          [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
        }}
      >
        <thead>
          <tr>
            <th>
              <button type="button">Sort Header</button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <button
                {...{ [KEYBOARD_ITEM_ATTR]: "row-1" }}
                tabIndex={0}
                type="button"
              >
                Single Pane Row 1
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    );
  }

  const view = renderSingleWindow("Search", TableOnlyApp);

  const row1 = await view.findByRole("button", { name: "Single Pane Row 1" });
  const sortHeader = view.getByRole("button", { name: "Sort Header" });
  row1.focus();

  // Shift+Tab from row 1 with no sidebar skips Sort Header to preceding window chrome.
  expect(fireEvent.keyDown(row1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).not.toBe(sortHeader);
  expect(document.activeElement).not.toBe(row1);
});
