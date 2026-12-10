import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { type ComponentType, useMemo } from "react";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import {
  forceMobileRoutedTier,
  forceTabletRoutedTier,
  renderRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "../window/WindowSidebarContext";
import { KEYBOARD_TAB_SCOPE_ATTR } from "./paneNavigation";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
});

function createLauncher(
  overrides: Record<string, ComponentType>,
): LauncherDefinition {
  const apps = { ...TEST_LAUNCHER.apps };
  for (const [appId, Component] of Object.entries(overrides)) {
    const existing = apps[appId];
    if (!existing) throw new Error(`Unknown test launcher app: ${appId}`);
    apps[appId] = { ...existing, createComponent: () => Component };
  }
  return { ...TEST_LAUNCHER, apps };
}

function ExplorerWithSidebarAndSearch({
  includeTrailingAction = false,
}: {
  includeTrailingAction?: boolean;
}) {
  const { setSidebar } = useWindowSidebar();
  const sidebar = useMemo(
    () => (
      <div data-keyboard-composite="true" data-keyboard-pane-primary="true">
        <button data-keyboard-item-key="folder-root" tabIndex={0} type="button">
          Root Folder
        </button>
      </div>
    ),
    [],
  );
  useRegisteredWindowSidebar({ setSidebar, sidebar });

  return (
    <div>
      <button type="button">Folder Actions</button>
      <input aria-label="Filter items" type="search" />
      <table data-keyboard-composite="true" data-keyboard-pane-primary="true">
        <thead>
          <tr>
            <th>
              <button type="button">Sort Name</button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <button
                data-keyboard-item-key="item-1"
                tabIndex={0}
                type="button"
              >
                Item 1
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      {includeTrailingAction ? <button type="button">Load more</button> : null}
    </div>
  );
}

test("pinned tablet rail bounces Tab with right content while keeping all content controls reachable and Shift+Tab escapable", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    view = renderRoutedPane(
      {},
      createLauncher({ explorer: ExplorerWithSidebarAndSearch }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );

    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    const notesLink = view.getByRole("link", { name: "Notes" });
    const rootFolder = await view.findByRole("button", { name: "Root Folder" });
    const folderActions = view.getByRole("button", { name: "Folder Actions" });
    const searchInput = view.getByRole("searchbox", { name: "Filter items" });
    const item1 = view.getByRole("button", { name: "Item 1" });

    // Roving tabIndex in the pinned rail: only the active app starts tabbable.
    expect(explorerLink.tabIndex).toBe(0);
    expect(contactsLink.tabIndex).toBe(-1);
    expect(notesLink.tabIndex).toBe(-1);

    // Forward Tab bounces strictly between the pinned rail and right content
    // primary item, skipping Explorer's internal sidebar and table headers.
    act(() => explorerLink.focus());
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(item1);
    expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(item1);

    // Shift+Tab from Item 1 reaches preceding controls inside content (Search,
    // Folder Actions), then bounces to the rail; Shift+Tab from the rail leaves
    // the loop cleanly so surrounding shell chrome is reachable (WCAG 2.1.2).
    expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(searchInput);
    expect(fireEvent.keyDown(searchInput, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(item1);

    act(() => searchInput.focus());
    expect(fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true })).toBe(
      true,
    );
    act(() => folderActions.focus());
    expect(
      fireEvent.keyDown(folderActions, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(document.activeElement).toBe(explorerLink);
    expect(
      fireEvent.keyDown(explorerLink, { key: "Tab", shiftKey: true }),
    ).toBe(true);

    // Internal sidebar enters content on Tab and rail on Shift+Tab; F6 cycles
    // all three panes [rail, sidebar, content].
    act(() => rootFolder.focus());
    expect(fireEvent.keyDown(rootFolder, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(item1);
    act(() => rootFolder.focus());
    expect(fireEvent.keyDown(rootFolder, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(explorerLink);

    expect(fireEvent.keyDown(explorerLink, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(rootFolder);
    expect(fireEvent.keyDown(rootFolder, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(item1);
    expect(fireEvent.keyDown(item1, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    // Surrounding shell chrome buttons are not trapped.
    const collapseButton = view.getByRole("button", {
      name: "Collapse navigation rail",
    });
    act(() => collapseButton.focus());
    expect(fireEvent.keyDown(collapseButton, { key: "Tab" })).toBe(true);
    const moveButton = view.getByRole("button", {
      name: "Move launcher to bottom",
    });
    act(() => moveButton.focus());
    expect(fireEvent.keyDown(moveButton, { key: "Tab" })).toBe(true);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("pinned tablet rail keeps trailing actions and multi-control Settings views reachable before bouncing back", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function ExplorerWithLoadMore() {
      return <ExplorerWithSidebarAndSearch includeTrailingAction />;
    }
    function MultiControlSettings() {
      return (
        <div>
          <button type="button">General</button>
          <input aria-label="Telemetry" type="checkbox" />
          <button type="button">Reset defaults</button>
        </div>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({
        contacts: MultiControlSettings,
        explorer: ExplorerWithLoadMore,
      }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const item1 = await view.findByRole("button", { name: "Item 1" });
    const loadMore = view.getByRole("button", { name: "Load more" });

    // Trailing Load more after primary table stays reachable on native Tab, and
    // forward Tab from Load more bounces cleanly back to the pinned rail.
    act(() => item1.focus());
    expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(true);
    act(() => loadMore.focus());
    expect(fireEvent.keyDown(loadMore, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    // In a multi-control view without a primary composite (like Settings),
    // intermediate controls keep native Tab traversal while edge controls bounce.
    fireEvent.click(view.getByRole("link", { name: "Contacts" }));
    const mountedContactsLink = view.getByRole("link", { name: "Contacts" });
    const generalButton = await view.findByRole("button", { name: "General" });
    const telemetry = view.getByRole("checkbox", { name: "Telemetry" });
    const resetButton = view.getByRole("button", { name: "Reset defaults" });

    expect(document.activeElement).toBe(generalButton);
    expect(fireEvent.keyDown(generalButton, { key: "Tab" })).toBe(true);
    expect(
      fireEvent.keyDown(generalButton, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(document.activeElement).toBe(mountedContactsLink);

    act(() => telemetry.focus());
    expect(fireEvent.keyDown(telemetry, { key: "Tab" })).toBe(true);
    act(() => resetButton.focus());
    expect(fireEvent.keyDown(resetButton, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(mountedContactsLink);
    expect(fireEvent.keyDown(mountedContactsLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(generalButton);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("pinned tablet rail preserves Tab inside content forms, sidebar forms, marked tab scopes, composite headers, and dialogs", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function FormsAndEditorsApp() {
      const { setSidebar } = useWindowSidebar();
      const sidebar = useMemo(
        () => (
          <form>
            <input aria-label="Sidebar filter" type="text" />
            <button type="submit">Apply</button>
          </form>
        ),
        [],
      );
      useRegisteredWindowSidebar({ setSidebar, sidebar });

      return (
        <div>
          <form>
            <input aria-label="Form title" type="text" />
            <button type="submit">Save</button>
          </form>
          <div {...{ [KEYBOARD_TAB_SCOPE_ATTR]: "true" }}>
            <input aria-label="First name" type="text" />
            <input aria-label="Last name" type="text" />
          </div>
          <table
            data-keyboard-composite="true"
            data-keyboard-pane-primary="true"
          >
            <thead>
              <tr>
                <th>
                  <button type="button">Sort Column</button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <button
                    data-keyboard-item-key="r1"
                    tabIndex={0}
                    type="button"
                  >
                    Row 1
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div aria-label="Confirm" role="dialog">
            <button type="button">Dialog OK</button>
          </div>
        </div>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({ explorer: FormsAndEditorsApp }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const sidebarFilter = await view.findByRole("textbox", {
      name: "Sidebar filter",
    });
    const sidebarApply = view.getByRole("button", { name: "Apply" });
    const formTitle = view.getByRole("textbox", { name: "Form title" });
    const saveButton = view.getByRole("button", { name: "Save" });
    const firstName = view.getByRole("textbox", { name: "First name" });
    const lastName = view.getByRole("textbox", { name: "Last name" });
    const sortColumn = view.getByRole("button", { name: "Sort Column" });
    const row1 = view.getByRole("button", { name: "Row 1" });
    const dialogOk = view.getByRole("button", { name: "Dialog OK" });

    // Inside a sidebar <form>: field-to-field Tab stays native, Shift+Tab from
    // first field returns to rail, and Tab from last field enters content.
    act(() => sidebarFilter.focus());
    expect(fireEvent.keyDown(sidebarFilter, { key: "Tab" })).toBe(true);
    expect(
      fireEvent.keyDown(sidebarFilter, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    act(() => sidebarApply.focus());
    expect(
      fireEvent.keyDown(sidebarApply, { key: "Tab", shiftKey: true }),
    ).toBe(true);
    expect(fireEvent.keyDown(sidebarApply, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(row1);

    // Inside content <form> and [data-keyboard-tab-scope="true"]: Tab steps
    // across fields; Shift+Tab from the very first control returns to rail.
    act(() => formTitle.focus());
    expect(fireEvent.keyDown(formTitle, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(formTitle, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(explorerLink);

    act(() => saveButton.focus());
    expect(fireEvent.keyDown(saveButton, { key: "Tab" })).toBe(true);
    act(() => firstName.focus());
    expect(fireEvent.keyDown(firstName, { key: "Tab" })).toBe(true);
    act(() => lastName.focus());
    expect(fireEvent.keyDown(lastName, { key: "Tab", shiftKey: true })).toBe(
      true,
    );

    // Table header chrome and dialogs stay native on Tab.
    act(() => sortColumn.focus());
    expect(fireEvent.keyDown(sortColumn, { key: "Tab" })).toBe(true);
    act(() => dialogOk.focus());
    expect(fireEvent.keyDown(dialogOk, { key: "Tab" })).toBe(true);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("pinned tablet rail leaves forward Tab native from the last field of a trailing scoped editor", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function TrailingScopedEditorApp() {
      return (
        <div {...{ [KEYBOARD_TAB_SCOPE_ATTR]: "true" }}>
          <input aria-label="Editor first" type="text" />
          <input aria-label="Editor last" type="text" />
        </div>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({ explorer: TrailingScopedEditorApp }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const firstField = await view.findByRole("textbox", {
      name: "Editor first",
    });
    const lastField = view.getByRole("textbox", { name: "Editor last" });

    // Shift+Tab from the first scoped field returns to the pinned rail, while
    // forward Tab from the last scoped field stays native (non-trapping).
    act(() => firstField.focus());
    expect(fireEvent.keyDown(firstField, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(explorerLink);

    act(() => lastField.focus());
    expect(fireEvent.keyDown(lastField, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(lastField);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("collapsed tablet rail, bottom launcher, and mobile tier do not bounce Tab into the drawer", async () => {
  function SinglePaneApp() {
    return <button type="button">Primary Button</button>;
  }
  const definition = createLauncher({ explorer: SinglePaneApp });

  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;
  try {
    view = renderRoutedPane({}, definition);
    const button = await view.findByRole("button", { name: "Primary Button" });
    act(() => button.focus());
    expect(fireEvent.keyDown(button, { key: "Tab" })).toBe(true);

    fireEvent.click(
      view.getByRole("button", { name: "Move launcher to bottom" }),
    );
    act(() => button.focus());
    expect(fireEvent.keyDown(button, { key: "Tab" })).toBe(true);
    view.unmount();
    view = undefined;
  } finally {
    view?.unmount();
    restoreTablet();
  }

  const restoreMobile = forceMobileRoutedTier();
  try {
    view = renderRoutedPane({}, definition);
    const button = await view.findByRole("button", { name: "Primary Button" });
    act(() => button.focus());
    expect(fireEvent.keyDown(button, { key: "Tab" })).toBe(true);
  } finally {
    view?.unmount();
    restoreMobile();
  }
});
