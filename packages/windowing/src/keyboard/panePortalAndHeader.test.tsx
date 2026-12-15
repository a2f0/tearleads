import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useEffect, useMemo, useState } from "react";
import { Menu } from "../menu/Menu";
import { MenuItem } from "../menu/MenuItem";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";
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
        const [menuOpen, setMenuOpen] = useState(false);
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
            <button type="button" onClick={() => setMenuOpen(true)}>
              Content Action
            </button>
            {menuOpen ? (
              <Menu
                onClose={() => setMenuOpen(false)}
                position={{ x: 10, y: 10 }}
              >
                <MenuItem label="Rename" onClick={() => {}} />
              </Menu>
            ) : null}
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
  function EdgeFocusHarness() {
    const { create } = useWindowActions();
    useEffect(() => {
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
      create("Edge", 0, 0, EdgeApp);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <EdgeFocusHarness />
    </WindowStateProvider>,
  );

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
  const restoreTablet = forceTabletRoutedTier();
  const onBack = mock(() => {});
  let view: ReturnType<typeof renderRoutedPane> | undefined;
  try {
    function RoutedTwoPaneApp() {
      const { setSidebar } = useWindowSidebar();
      const back = useMemo(() => ({ label: "Back", onClick: onBack }), []);
      useWindowBackAction(back);
      const sidebar = useMemo(
        () => (
          <div
            {...{
              [KEYBOARD_COMPOSITE_ATTR]: "true",
              [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
            }}
          >
            <button
              {...{ [KEYBOARD_ITEM_ATTR]: "routed-side-1" }}
              tabIndex={0}
              type="button"
            >
              Routed Side 1
            </button>
          </div>
        ),
        [],
      );
      useRegisteredWindowSidebar({ setSidebar, sidebar });
      return (
        <div
          {...{
            [KEYBOARD_COMPOSITE_ATTR]: "true",
            [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
          }}
        >
          <button
            {...{ [KEYBOARD_ITEM_ATTR]: "routed-item-1" }}
            tabIndex={0}
            type="button"
          >
            Routed Item 1
          </button>
        </div>
      );
    }

    view = renderRoutedPane(
      {},
      {
        ...TEST_LAUNCHER,
        apps: {
          ...TEST_LAUNCHER.apps,
          explorer: {
            createComponent: () => RoutedTwoPaneApp,
            title: "Explorer",
          },
        },
      },
    );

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
    view?.unmount();
    restoreTablet();
  }
});

test("single-pane window Shift+Tab from first table item skips thead straight to window chrome", async () => {
  function SinglePaneTableWindow() {
    const { create } = useWindowActions();
    useEffect(() => {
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
      create("Search", 0, 0, TableOnlyApp);
    }, [create]);
    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <SinglePaneTableWindow />
    </WindowStateProvider>,
  );

  const row1 = await view.findByRole("button", { name: "Single Pane Row 1" });
  const sortHeader = view.getByRole("button", { name: "Sort Header" });
  row1.focus();

  // Shift+Tab from row 1 with no sidebar skips Sort Header to preceding window chrome.
  expect(fireEvent.keyDown(row1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).not.toBe(sortHeader);
  expect(document.activeElement).not.toBe(row1);
});
