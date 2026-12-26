import { afterEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { useMemo } from "react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import { RoutedPane } from "../routed/RoutedPane";
import {
  createLauncherWithOverrides,
  forceTabletRoutedTier,
  renderTieredRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";
import { renderSingleWindow } from "../window/desktop.testUtils";
import { useWindowBackAction } from "../window/WindowMenuContext";
import { WindowStateProvider } from "../window/WindowStateProvider";
import { renderMemoryRoutedPane } from "./paneKeyboard.testUtils";
import { KEYBOARD_TAB_SCOPE_ATTR } from "./paneNavigation";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
  window.history.replaceState(null, "", "/");
});

test("plain ArrowLeft and ArrowRight step Back and Forward across multiple RoutedPane routes while keeping focus in the pane", () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof render> | undefined;

  try {
    function ExplorerBody() {
      return <button type="button">Explorer Row</button>;
    }
    function ContactsBody() {
      return <button type="button">Contacts Row</button>;
    }
    function NotesBody() {
      return <button type="button">Notes Row</button>;
    }

    view = renderMemoryRoutedPane(
      createLauncherWithOverrides({
        contacts: ContactsBody,
        explorer: ExplorerBody,
        notes: NotesBody,
      }),
    );

    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    fireEvent.click(view.getByRole("link", { name: "Contacts" }));
    fireEvent.click(view.getByRole("link", { name: "Notes" }));

    const notesRow = view.getByRole("button", { name: "Notes Row" });
    expect(document.activeElement).toBe(notesRow);

    // Held repeat key must not trigger history navigation.
    expect(
      fireEvent.keyDown(notesRow, { key: "ArrowLeft", repeat: true }),
    ).toBe(true);
    expect(view.queryByRole("button", { name: "Notes Row" })).toBeTruthy();

    // Consecutive ArrowLeft steps Notes -> Contacts -> Explorer and keeps focus
    // inside the pane across remounts so the next arrow key works immediately.
    expect(fireEvent.keyDown(notesRow, { key: "ArrowLeft" })).toBe(false);
    const contactsRow = view.getByRole("button", { name: "Contacts Row" });
    expect(document.activeElement).toBe(contactsRow);

    expect(fireEvent.keyDown(contactsRow, { key: "ArrowLeft" })).toBe(false);
    const explorerRow = view.getByRole("button", { name: "Explorer Row" });
    expect(document.activeElement).toBe(explorerRow);

    // At the start of history, ArrowLeft is not consumed.
    expect(fireEvent.keyDown(explorerRow, { key: "ArrowLeft" })).toBe(true);

    // Consecutive ArrowRight steps Explorer -> Contacts -> Notes.
    expect(fireEvent.keyDown(explorerRow, { key: "ArrowRight" })).toBe(false);
    const contactsAgain = view.getByRole("button", { name: "Contacts Row" });
    expect(document.activeElement).toBe(contactsAgain);

    expect(fireEvent.keyDown(contactsAgain, { key: "ArrowRight" })).toBe(false);
    const notesAgain = view.getByRole("button", { name: "Notes Row" });
    expect(document.activeElement).toBe(notesAgain);

    // At the end of history, ArrowRight is not consumed.
    expect(fireEvent.keyDown(notesAgain, { key: "ArrowRight" })).toBe(true);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("plain ArrowLeft and ArrowRight do not hijack editors, sliders, radios, tabs, toolbars, separators, dialogs, or the bottom sheet", async () => {
  const onBack = mock(() => {});
  function ControlsApp() {
    const back = useMemo(() => ({ label: "Back", onClick: onBack }), []);
    useWindowBackAction(back);
    return (
      <div>
        <input aria-label="Search field" type="search" />
        <input aria-label="History slider" max={10} min={0} type="range" />
        <div role="radiogroup">
          <input aria-label="Light theme" name="theme" type="radio" />
        </div>
        <div role="tablist">
          <button aria-selected="true" role="tab" type="button">
            General
          </button>
        </div>
        <div role="toolbar">
          <button type="button">Solo Toolbar Button</button>
        </div>
        <hr aria-label="Column divider" tabIndex={0} />
        <button
          aria-expanded="false"
          aria-label="Folder Picker"
          role="combobox"
          type="button"
        >
          Folder Picker
        </button>
        <form>
          <input aria-label="Form checkbox" type="checkbox" />
          <button type="submit">Save Draft</button>
        </form>
        <div {...{ [KEYBOARD_TAB_SCOPE_ATTR]: "true" }}>
          <button type="button">Scoped Editor Action</button>
        </div>
        <div aria-label="Confirm" role="dialog">
          <button type="button">Dialog Action</button>
        </div>
        <button type="button">Plain Content Button</button>
      </div>
    );
  }

  const { restore, view } = renderTieredRoutedPane(
    "tablet",
    {},
    createLauncherWithOverrides({ explorer: ControlsApp }),
  );
  try {
    const preservedTargets = [
      await view.findByRole("searchbox", { name: "Search field" }),
      view.getByRole("slider", { name: "History slider" }),
      view.getByRole("radio", { name: "Light theme" }),
      view.getByRole("tab", { name: "General" }),
      view.getByRole("button", { name: "Solo Toolbar Button" }),
      view.getByRole("separator", { name: "Column divider" }),
      view.getByRole("combobox", { name: "Folder Picker" }),
      view.getByRole("checkbox", { name: "Form checkbox" }),
      view.getByRole("button", { name: "Save Draft" }),
      view.getByRole("button", { name: "Scoped Editor Action" }),
      view.getByRole("button", { name: "Dialog Action" }),
    ];

    for (const target of preservedTargets) {
      act(() => target.focus());
      expect(fireEvent.keyDown(target, { key: "ArrowLeft" })).toBe(true);
      expect(fireEvent.keyDown(target, { key: "ArrowRight" })).toBe(true);
    }
    expect(onBack).not.toHaveBeenCalled();

    // Open bottom launcher sheet and filter to one match: ArrowLeft must not
    // navigate Back behind the open sheet.
    fireEvent.click(
      view.getByRole("button", { name: "Move launcher to bottom" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Menu" }));
    const sheetSearch = view.getByRole("searchbox", { name: "Search apps" });
    fireEvent.change(sheetSearch, { target: { value: "Notes" } });
    const singleTile = view.getByRole("link", { name: "Notes" });
    act(() => singleTile.focus());
    expect(fireEvent.keyDown(singleTile, { key: "ArrowLeft" })).toBe(true);
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "Close menu" }));

    // On a plain button outside horizontal widgets, ArrowLeft invokes Back.
    const plainButton = view.getByRole("button", {
      name: "Plain Content Button",
    });
    act(() => plainButton.focus());
    expect(fireEvent.keyDown(plainButton, { key: "ArrowLeft" })).toBe(false);
    expect(onBack).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

test("ArrowLeft invokes Back in desktop Window and body-level ArrowLeft/ArrowRight isolate multi-pane hosts", async () => {
  const onWindowBack = mock(() => {});

  function SampleApp() {
    const back = useMemo(() => ({ label: "Back", onClick: onWindowBack }), []);
    useWindowBackAction(back);
    return <button type="button">Window Item</button>;
  }

  const windowView = renderSingleWindow("Explorer", SampleApp);
  const windowItem = await windowView.findByRole("button", {
    name: "Window Item",
  });
  act(() => windowItem.focus());
  expect(fireEvent.keyDown(windowItem, { key: "ArrowLeft" })).toBe(false);
  expect(onWindowBack).toHaveBeenCalledTimes(1);
  windowView.unmount();

  // Sole visible RoutedPane responds to body-level ArrowLeft/ArrowRight, while
  // side-by-side RoutedPanes ignore ambiguous body-level arrow events.
  const restoreTablet = forceTabletRoutedTier();
  let multiView: ReturnType<typeof render> | undefined;
  try {
    const singleView = renderMemoryRoutedPane(TEST_LAUNCHER);
    fireEvent.click(
      singleView.getByRole("button", { name: "Expand navigation rail" }),
    );
    fireEvent.click(singleView.getByRole("link", { name: "Contacts" }));
    expect(
      singleView.container.querySelector(".routed-pane-title")?.textContent,
    ).toBe("Contacts");

    act(() => {
      document.body.focus();
      fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    });
    expect(
      singleView.container.querySelector(".routed-pane-title")?.textContent,
    ).toBe("Explorer");

    act(() => {
      document.body.focus();
      fireEvent.keyDown(document.body, { key: "ArrowRight" });
    });
    expect(
      singleView.container.querySelector(".routed-pane-title")?.textContent,
    ).toBe("Contacts");
    singleView.unmount();

    multiView = render(
      <>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_LAUNCHER}
            mode="routed"
            routeWindowEnabled={false}
            routing="memory"
          >
            <RoutedPane
              className="pane-left"
              launcherPlacement="bottom"
              menuIcon={<svg aria-hidden="true" />}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_LAUNCHER}
            mode="routed"
            routeWindowEnabled={false}
            routing="memory"
          >
            <RoutedPane
              className="pane-right"
              launcherPlacement="bottom"
              menuIcon={<svg aria-hidden="true" />}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
      </>,
    );
    const leftPane = multiView.container.querySelector(".pane-left");
    if (!(leftPane instanceof HTMLElement)) {
      throw new Error("Expected left routed pane.");
    }
    fireEvent.click(within(leftPane).getByRole("button", { name: "Menu" }));
    fireEvent.click(within(leftPane).getByRole("link", { name: "Contacts" }));
    expect(
      multiView.container.querySelector(".pane-left .routed-pane-title")
        ?.textContent,
    ).toBe("Contacts");

    act(() => {
      document.body.focus();
      fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    });
    expect(
      multiView.container.querySelector(".pane-left .routed-pane-title")
        ?.textContent,
    ).toBe("Contacts");
  } finally {
    multiView?.unmount();
    restoreTablet();
  }
});
