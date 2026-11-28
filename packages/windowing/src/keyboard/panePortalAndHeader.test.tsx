import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useEffect, useMemo } from "react";
import { Menu } from "../menu/Menu";
import { MenuItem } from "../menu/MenuItem";
import { Window } from "../window/Window";
import { useWindowBackAction } from "../window/WindowMenuContext";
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
  KEYBOARD_COMPOSITE_HEADER_ATTR,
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

test("portaled Menu inside a window isolates F6, Tab, and Alt+ArrowLeft from pane navigation", async () => {
  const onBack = mock(() => {});

  function MenuWindowHarness() {
    const { create } = useWindowActions();
    useEffect(() => {
      function AppWithMenu() {
        const { setSidebar } = useWindowSidebar();
        const backAction = useMemo(
          () => ({ label: "Back", onClick: onBack }),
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
                {...{ [KEYBOARD_ITEM_ATTR]: "side-1" }}
                tabIndex={0}
                type="button"
              >
                Sidebar Item
              </button>
            </div>
          ),
          [],
        );
        useRegisteredWindowSidebar({ setSidebar, sidebar });

        return (
          <div>
            <button type="button">Content Action</button>
            <Menu onClose={() => {}} position={{ x: 10, y: 10 }}>
              <MenuItem label="Rename" onClick={() => {}} />
            </Menu>
          </div>
        );
      }

      create("Explorer", 0, 0, AppWithMenu);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <MenuWindowHarness />
    </WindowStateProvider>,
  );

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

  // Tab is also ignored by Window's pane handler (left to Menu's own leaveMenu).
  expect(fireEvent.keyDown(renameButton, { key: "Tab" })).toBe(true);
  expect(onBack).not.toHaveBeenCalled();
});

test("Tab and Shift+Tab skip sibling composite headers marked with data-keyboard-composite-header", async () => {
  function GridWindowHarness() {
    const { create } = useWindowActions();
    useEffect(() => {
      function GridApp() {
        const { setSidebar } = useWindowSidebar();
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
            </div>
          ),
          [],
        );
        useRegisteredWindowSidebar({ setSidebar, sidebar });

        return (
          <div>
            <input aria-label="Search grid" type="search" />
            <div {...{ [KEYBOARD_COMPOSITE_HEADER_ATTR]: "true" }}>
              <button type="button">Sort: Name</button>
            </div>
            <div
              {...{
                [KEYBOARD_COMPOSITE_ATTR]: "true",
                [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
              }}
            >
              <button
                {...{ [KEYBOARD_ITEM_ATTR]: "tile-1" }}
                tabIndex={0}
                type="button"
              >
                Tile 1
              </button>
            </div>
          </div>
        );
      }

      create("Grid", 0, 0, GridApp);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <GridWindowHarness />
    </WindowStateProvider>,
  );

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const search = await view.findByRole("searchbox", { name: "Search grid" });
  const tile1 = await view.findByRole("button", { name: "Tile 1" });

  // Tab from sidebar jumps straight to primary Tile 1.
  folderA.focus();
  expect(fireEvent.keyDown(folderA, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  // Shift+Tab from Tile 1 skips the sibling grid sort header straight to Search.
  expect(fireEvent.keyDown(tile1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(search);

  // Tab from Search skips the sibling grid sort header straight back to Tile 1.
  expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(tile1);
});
