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

test("Tab preserves field-to-field movement inside multi-field forms and toggles to sidebar at form boundaries", async () => {
  function TwoPaneFormWindowHarness() {
    const { create } = useWindowActions();

    useEffect(() => {
      function FormApp() {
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
            <div>
              <input aria-label="First name" type="text" />
              <input aria-label="Last name" type="text" />
            </div>
            <button type="button">Copy user ID</button>
            <form>
              <input aria-label="Device name" type="text" />
              <button type="submit">Save device</button>
            </form>
          </div>
        );
      }

      create("Org Manager", 0, 0, FormApp);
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
  const copyId = view.getByRole("button", { name: "Copy user ID" });
  const deviceName = view.getByRole("textbox", { name: "Device name" });
  const saveDevice = view.getByRole("button", { name: "Save device" });

  // Editable fields outside a <form> keep native Tab between adjacent inputs,
  // skip non-editable buttons between field groups, and toggle to sidebar at boundaries.
  firstName.focus();
  expect(fireEvent.keyDown(firstName, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(firstName, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(directory);

  lastName.focus();
  expect(fireEvent.keyDown(lastName, { key: "Tab", shiftKey: true })).toBe(
    true,
  );
  // Forward Tab from Last name skips Copy user ID straight to Device name.
  expect(fireEvent.keyDown(lastName, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(deviceName);

  // Inside a <form>, Tab advances to the submit button and toggles to sidebar at the end.
  expect(fireEvent.keyDown(deviceName, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(deviceName, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(directory);

  saveDevice.focus();
  expect(fireEvent.keyDown(saveDevice, { key: "Tab", shiftKey: true })).toBe(
    true,
  );
  expect(fireEvent.keyDown(saveDevice, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(directory);

  // Non-form button outside <form> toggles directly to sidebar.
  copyId.focus();
  expect(fireEvent.keyDown(copyId, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(directory);
});
