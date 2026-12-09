import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useEffect, useMemo } from "react";
import { Window } from "../window/Window";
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

test("two-pane form and settings views without a content primary composite keep all controls Tab-reachable", async () => {
  function TwoPaneFormWindowHarness() {
    const { create } = useWindowActions();

    useEffect(() => {
      function SettingsAndFormApp() {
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
                {...{ [KEYBOARD_ITEM_ATTR]: "section-profile" }}
                tabIndex={0}
                type="button"
              >
                Directory
              </button>
            </div>
          ),
          [],
        );
        useRegisteredWindowSidebar({ setSidebar, sidebar });

        return (
          <div>
            <input aria-label="First name" type="text" />
            <input aria-label="Last name" type="text" />
            <input aria-label="Enable notifications" type="checkbox" />
            <button type="button">Copy user ID</button>
          </div>
        );
      }

      create("Settings", 0, 0, SettingsAndFormApp);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <TwoPaneFormWindowHarness />
    </WindowStateProvider>,
  );

  const directory = await view.findByRole("button", { name: "Directory" });
  const firstName = view.getByRole("textbox", { name: "First name" });
  const lastName = view.getByRole("textbox", { name: "Last name" });
  const checkbox = view.getByRole("checkbox", { name: "Enable notifications" });
  const copyId = view.getByRole("button", { name: "Copy user ID" });

  // Tab from sidebar enters the first content control; Shift+Tab from sidebar
  // stays non-trapping so surrounding chrome remains reachable.
  directory.focus();
  expect(fireEvent.keyDown(directory, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(firstName);

  directory.focus();
  expect(fireEvent.keyDown(directory, { key: "Tab", shiftKey: true })).toBe(
    true,
  );

  // Every control in content (inputs, checkboxes, buttons) stays on native Tab,
  // Shift+Tab from the first control returns to sidebar, and forward Tab from
  // the last control exits content cleanly.
  firstName.focus();
  expect(fireEvent.keyDown(firstName, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(firstName, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(directory);

  lastName.focus();
  expect(fireEvent.keyDown(lastName, { key: "Tab" })).toBe(true);
  checkbox.focus();
  expect(fireEvent.keyDown(checkbox, { key: "Tab" })).toBe(true);
  copyId.focus();
  expect(fireEvent.keyDown(copyId, { key: "Tab" })).toBe(true);
});

test("dual-primary two-pane view steps through inline <form> controls (including tabIndex=-1 targets) and leaves host chrome untrap-free", async () => {
  function DualPrimaryWithFormHarness() {
    const { create } = useWindowActions();

    useEffect(() => {
      function DualPrimaryApp() {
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
                {...{ [KEYBOARD_ITEM_ATTR]: "side-1" }}
                tabIndex={0}
                type="button"
              >
                Identities
              </button>
            </div>
          ),
          [],
        );
        useRegisteredWindowSidebar({ setSidebar, sidebar });

        return (
          <div>
            <form>
              <input aria-label="Search identities" type="text" />
              <span data-testid="form-note" tabIndex={-1}>
                Help
              </span>
              <button type="submit">Apply filter</button>
            </form>
            <div
              {...{
                [KEYBOARD_COMPOSITE_ATTR]: "true",
                [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
              }}
            >
              <button
                {...{ [KEYBOARD_ITEM_ATTR]: "id-1" }}
                tabIndex={0}
                type="button"
              >
                Identity 1
              </button>
            </div>
          </div>
        );
      }

      create("Root", 0, 0, DualPrimaryApp);
    }, [create]);

    return <RenderedWindows />;
  }

  const view = render(
    <WindowStateProvider>
      <DualPrimaryWithFormHarness />
    </WindowStateProvider>,
  );

  const sidebarItem = await view.findByRole("button", { name: "Identities" });
  const searchInput = view.getByRole("textbox", { name: "Search identities" });
  const formNote = view.getByTestId("form-note");
  const submitButton = view.getByRole("button", { name: "Apply filter" });
  const identityRow = view.getByRole("button", { name: "Identity 1" });

  // Inside <form>, forward Tab advances natively to Apply filter; Shift+Tab
  // from the first control toggles to sidebar.
  searchInput.focus();
  expect(fireEvent.keyDown(searchInput, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(sidebarItem);

  // Programmatic tabIndex=-1 focus inside <form> advances to adjacent form
  // controls instead of jumping straight to the sidebar.
  formNote.focus();
  expect(fireEvent.keyDown(formNote, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(submitButton);

  formNote.focus();
  expect(fireEvent.keyDown(formNote, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(searchInput);

  // At the end of <form>, forward Tab moves natively to the following primary
  // composite item, where Tab toggles straight back to the sidebar.
  submitButton.focus();
  expect(fireEvent.keyDown(submitButton, { key: "Tab" })).toBe(true);

  // Primary composite items toggle directly between sidebar and content.
  identityRow.focus();
  expect(fireEvent.keyDown(identityRow, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(sidebarItem);

  // Surrounding window chrome (e.g. File menu trigger) is NOT trapped by Tab.
  const fileMenuButton = view.getByRole("menuitem", { name: "File" });
  fileMenuButton.focus();
  expect(fireEvent.keyDown(fileMenuButton, { key: "Tab" })).toBe(true);
});
