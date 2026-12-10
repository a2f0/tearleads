import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  type ComponentType,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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

function forceCoarseTabletRoutedTier(): () => void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query: string): MediaQueryList => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: query.includes("min-width") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
  return () => {
    window.matchMedia = originalMatchMedia;
  };
}

function ExplorerWithSidebarAndSearch() {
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
    </div>
  );
}

test("pinned tablet rail bounces Tab and Shift+Tab strictly between the left drawer and main right content pane", async () => {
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
    const searchInput = view.getByRole("searchbox", { name: "Filter items" });
    const item1 = view.getByRole("button", { name: "Item 1" });

    // Roving tabIndex in the pinned rail: only the active app starts tabbable.
    expect(explorerLink.tabIndex).toBe(0);
    expect(contactsLink.tabIndex).toBe(-1);
    expect(notesLink.tabIndex).toBe(-1);

    // Tab and Shift+Tab bounce directly between the pinned rail and right
    // content pane, skipping the internal app sidebar.
    act(() => explorerLink.focus());
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(item1);
    expect(fireEvent.keyDown(item1, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);
    expect(
      fireEvent.keyDown(explorerLink, { key: "Tab", shiftKey: true }),
    ).toBe(false);
    expect(document.activeElement).toBe(item1);
    expect(fireEvent.keyDown(item1, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(explorerLink);

    // Search input outside a <form> also bounces to the rail and is remembered
    // on the bounce back (like commandsnippets tags <-> entries).
    act(() => searchInput.focus());
    expect(fireEvent.keyDown(searchInput, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(searchInput);

    // Arrow keys update the rail's roving tab stop so bouncing back returns to it.
    act(() => explorerLink.focus());
    fireEvent.keyDown(explorerLink, { key: "ArrowDown" });
    expect(document.activeElement).toBe(contactsLink);
    expect(contactsLink.tabIndex).toBe(0);
    expect(explorerLink.tabIndex).toBe(-1);
    expect(fireEvent.keyDown(contactsLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(searchInput);
    expect(fireEvent.keyDown(searchInput, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(contactsLink);

    // Focusing the internal sidebar still enters the rail <-> content loop on
    // Tab / Shift+Tab, while F6 cycles all three panes [rail, sidebar, content].
    act(() => rootFolder.focus());
    expect(fireEvent.keyDown(rootFolder, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(searchInput);
    act(() => rootFolder.focus());
    expect(fireEvent.keyDown(rootFolder, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(contactsLink);

    expect(fireEvent.keyDown(contactsLink, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(rootFolder);
    expect(fireEvent.keyDown(rootFolder, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(item1);
    expect(fireEvent.keyDown(item1, { key: "F6" })).toBe(false);
    expect(document.activeElement).toBe(contactsLink);

    // Surrounding shell chrome buttons are NOT trapped.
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

test("pinned tablet rail falls back cleanly when remembered content control detaches or content starts empty", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    let finishLoad: (() => void) | undefined;

    function DynamicContentApp() {
      const [loaded, setLoaded] = useState(false);
      const [showFilter, setShowFilter] = useState(true);
      finishLoad = () => setLoaded(true);
      return (
        <div>
          {loaded ? (
            <>
              {showFilter ? (
                <input aria-label="Dynamic filter" type="search" />
              ) : null}
              <button onClick={() => setShowFilter(false)} type="button">
                Loaded Row 1
              </button>
            </>
          ) : (
            <span>Loading...</span>
          )}
        </div>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({ explorer: DynamicContentApp }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const main = view.container.querySelector<HTMLElement>(
      '[data-keyboard-pane="content"]',
    );
    if (!main) throw new Error("Expected routed content pane.");

    // While content has no tabbables, bouncing lands on <main> and bounces back
    // without remembering <main> itself.
    act(() => explorerLink.focus());
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(main);
    expect(fireEvent.keyDown(main, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    // Once content finishes loading, bouncing back lands on the first control.
    act(() => finishLoad?.());
    const filter = await view.findByRole("searchbox", {
      name: "Dynamic filter",
    });
    const row1 = view.getByRole("button", { name: "Loaded Row 1" });
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(filter);

    // Bounce from filter to rail, detach filter, then bounce back -> Loaded Row 1.
    expect(fireEvent.keyDown(filter, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);
    fireEvent.click(row1);
    expect(
      view.queryByRole("searchbox", { name: "Dynamic filter" }),
    ).toBeNull();
    act(() => explorerLink.focus());
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(row1);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("pinned tablet rail preserves Tab inside forms, marked tab scopes, composite headers, and dialogs", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function FormsAndEditorsApp() {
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
    const formTitle = await view.findByRole("textbox", { name: "Form title" });
    const saveButton = view.getByRole("button", { name: "Save" });
    const firstName = view.getByRole("textbox", { name: "First name" });
    const lastName = view.getByRole("textbox", { name: "Last name" });
    const sortColumn = view.getByRole("button", { name: "Sort Column" });
    const dialogOk = view.getByRole("button", { name: "Dialog OK" });

    // Inside <form>: Tab steps across fields; Shift+Tab from the very first
    // control returns to the pinned rail and remembers the form field.
    act(() => formTitle.focus());
    expect(fireEvent.keyDown(formTitle, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(formTitle, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(explorerLink);
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(formTitle);

    act(() => saveButton.focus());
    expect(fireEvent.keyDown(saveButton, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(saveButton, { key: "Tab", shiftKey: true })).toBe(
      true,
    );

    // Marked [data-keyboard-tab-scope="true"] editors keep field-to-field Tab.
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

test("switching apps from the pinned tablet rail lands focus in the new app so Tab bounces immediately", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function ContactsWithButton() {
      return <button type="button">Contact Row 1</button>;
    }
    function SearchWithAutoFocus() {
      const ref = useRef<HTMLInputElement>(null);
      useEffect(() => {
        ref.current?.focus();
      }, []);
      return <input aria-label="Global search" ref={ref} type="search" />;
    }

    view = renderRoutedPane(
      {},
      createLauncher({
        contacts: ContactsWithButton,
        notes: SearchWithAutoFocus,
      }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    act(() => contactsLink.focus());
    fireEvent.click(contactsLink);

    const contactRow1 = await view.findByRole("button", {
      name: "Contact Row 1",
    });
    expect(document.activeElement).toBe(contactRow1);

    const mountedContactsLink = view.getByRole("link", { name: "Contacts" });
    expect(fireEvent.keyDown(contactRow1, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(mountedContactsLink);

    // Child auto-focus (e.g. Search/Explorer/Calendar) wins when present.
    fireEvent.click(view.getByRole("link", { name: "Notes" }));
    const globalSearch = await view.findByRole("searchbox", {
      name: "Global search",
    });
    expect(document.activeElement).toBe(globalSearch);
    expect(fireEvent.keyDown(globalSearch, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(
      view.getByRole("link", { name: "Notes" }),
    );
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("switching apps from the pinned rail on a coarse-pointer tablet keeps focus on the rail link", async () => {
  const restoreCoarse = forceCoarseTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function ContactsWithInput() {
      return <input aria-label="Contact filter" type="search" />;
    }

    view = renderRoutedPane(
      {},
      createLauncher({ contacts: ContactsWithInput }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    act(() => contactsLink.focus());
    fireEvent.click(contactsLink);

    const mountedContactsLink = await view.findByRole("link", {
      name: "Contacts",
    });
    expect(document.activeElement).toBe(mountedContactsLink);
  } finally {
    view?.unmount();
    restoreCoarse();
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
