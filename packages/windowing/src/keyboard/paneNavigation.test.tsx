import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useMemo, useState } from "react";
import {
  forceMobileRoutedTier,
  forceTabletRoutedTier,
  renderRoutedPane,
} from "../routed/routedPane.testUtils";
import { Window } from "../window/Window";
import { WindowMenuBar } from "../window/WindowMenuBar";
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
import { useRovingToolbar } from "./rovingToolbar";

afterEach(cleanup);

function RenderedWindows() {
  const { windows } = useWindowStateData();
  return windows.map((window) => (
    <Window key={window.id} windowId={window.id} />
  ));
}

function TwoPaneWindowHarness({
  includeSearch = false,
  includeTrailingAction = false,
  onBack,
  showDialog = false,
}: {
  includeSearch?: boolean;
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
          <button type="button">Folder Actions</button>
          {includeSearch ? (
            <input aria-label="Filter items" type="search" />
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
  }, [create, includeSearch, includeTrailingAction, onBack, showDialog]);

  return <RenderedWindows />;
}

test("Tab and Shift+Tab jump cleanly between sidebar and content primary item without snagging on chrome", async () => {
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
  // folder header actions, sort header, column resize handle, and column gear.
  expect(fireEvent.keyDown(folderA, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  // Shift+Tab from item 1 jumps cleanly back to Folder A.
  expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(folderA);

  // Tab from item 1 with no trailing controls also cycles back to Folder A.
  item1.focus();
  expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(folderA);
});

test("Tab and Shift+Tab respect leading search inputs and trailing actions around a primary list", async () => {
  const view = render(
    <WindowStateProvider>
      <TwoPaneWindowHarness includeSearch includeTrailingAction />
    </WindowStateProvider>,
  );

  const folderA = await view.findByRole("button", { name: "Folder A" });
  const search = await view.findByRole("searchbox", { name: "Filter items" });
  const item1 = await view.findByRole("button", { name: "Item 1" });

  // Shift+Tab from primary list visits the leading search input instead of
  // table headers, and Tab from the search input glides straight back to item 1.
  item1.focus();
  expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(search);

  expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(item1);

  // Because a trailing "Load more" button exists after the table, Tab does not
  // hijack focus back to the sidebar (leaves normal forward Tab progression).
  expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(true);
  expect(document.activeElement).toBe(item1);

  // Shift+Tab from the search input jumps back to the sidebar once no earlier
  // editable control precedes it.
  search.focus();
  fireEvent.keyDown(search, { key: "F6", shiftKey: true });
  expect(document.activeElement).toBe(folderA);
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

test("WindowMenuBar supports full WAI-ARIA menubar keyboard navigation", async () => {
  const onNew = mock(() => {});
  const onToggle = mock(() => {});
  const view = render(
    <WindowMenuBar
      menus={[
        {
          items: [
            { id: "new", label: "New", onClick: onNew },
            {
              disabled: true,
              id: "disabled",
              label: "Disabled",
              onClick: () => {},
            },
            { id: "close", label: "Close", onClick: () => {} },
          ],
          label: "File",
        },
        {
          items: [{ id: "toggle", label: "Toggle Sidebar", onClick: onToggle }],
          label: "View",
        },
      ]}
    />,
  );

  const fileTrigger = view.getByRole("menuitem", { name: "File" });
  const viewTrigger = view.getByRole("menuitem", { name: "View" });
  expect(fileTrigger.tabIndex).toBe(0);
  expect(viewTrigger.tabIndex).toBe(-1);

  fileTrigger.focus();
  fireEvent.keyDown(fileTrigger, { key: "ArrowRight" });
  expect(document.activeElement).toBe(viewTrigger);
  expect(viewTrigger.tabIndex).toBe(0);
  expect(fileTrigger.tabIndex).toBe(-1);

  fireEvent.keyDown(viewTrigger, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(fileTrigger);

  // ArrowDown opens menu and focuses first enabled item.
  fireEvent.keyDown(fileTrigger, { key: "ArrowDown" });
  const newItem = await view.findByRole("menuitem", { name: "New" });
  const closeItem = view.getByRole("menuitem", { name: "Close" });
  await waitFor(() => {
    expect(document.activeElement).toBe(newItem);
  });

  // ArrowDown skips the disabled item to Close.
  fireEvent.keyDown(newItem, { key: "ArrowDown" });
  expect(document.activeElement).toBe(closeItem);

  // ArrowRight while open switches to View menu and focuses its first item.
  fireEvent.keyDown(closeItem, { key: "ArrowRight" });
  const toggleItem = await view.findByRole("menuitem", {
    name: "Toggle Sidebar",
  });
  await waitFor(() => {
    expect(document.activeElement).toBe(toggleItem);
  });

  // Escape closes the menu and restores focus to View trigger.
  fireEvent.keyDown(toggleItem, { key: "Escape" });
  expect(view.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(viewTrigger);
});

test("useRovingToolbar keeps a single Tab stop and moves with Left/Right/Home/End", () => {
  function DemoToolbar() {
    const [hideMiddle, setHideMiddle] = useState(false);
    const roving = useRovingToolbar<HTMLDivElement>();
    return (
      <div
        onFocusCapture={roving.onFocusCapture}
        onKeyDown={roving.onKeyDown}
        ref={roving.ref}
        role="toolbar"
      >
        <button type="button">First</button>
        {hideMiddle ? null : <button type="button">Second</button>}
        <button disabled type="button">
          Disabled
        </button>
        <button onClick={() => setHideMiddle(true)} type="button">
          Third
        </button>
      </div>
    );
  }

  const view = render(<DemoToolbar />);
  const first = view.getByRole("button", { name: "First" });
  const second = view.getByRole("button", { name: "Second" });
  const third = view.getByRole("button", { name: "Third" });

  expect(first.tabIndex).toBe(0);
  expect(second.tabIndex).toBe(-1);
  expect(third.tabIndex).toBe(-1);

  first.focus();
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(document.activeElement).toBe(second);
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);

  fireEvent.keyDown(second, { key: "End" });
  expect(document.activeElement).toBe(third);
  expect(third.tabIndex).toBe(0);

  fireEvent.keyDown(third, { key: "Home" });
  expect(document.activeElement).toBe(first);
  expect(first.tabIndex).toBe(0);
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
    const explorerTile = mobileView.getByRole("link", { name: "Explorer" });
    const contactsTile = mobileView.getByRole("link", { name: "Contacts" });
    explorerTile.focus();
    fireEvent.keyDown(explorerTile, { key: "ArrowRight" });
    expect(document.activeElement).toBe(contactsTile);
    fireEvent.keyDown(contactsTile, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(explorerTile);
  } finally {
    mobileView?.unmount();
    restoreMobile();
  }
});
