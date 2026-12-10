import { afterEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { type ComponentType, useEffect, useMemo } from "react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { RoutedPane } from "../routed/RoutedPane";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";
import {
  INITIAL_ROUTED_PANE_PENDING_FOCUS,
  resolvePendingFocusAction,
  transitionRoutedPanePendingFocus,
} from "../routed/routedPaneFocusMachine";
import { Window } from "../window/Window";
import { useWindowBackAction } from "../window/WindowMenuContext";
import {
  useWindowActions,
  useWindowStateData,
  WindowStateProvider,
} from "../window/WindowStateProvider";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
  window.history.replaceState(null, "", "/");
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

test("routedPaneFocusMachine transitions rail switches, history steps, and token-scoped expirations cleanly", () => {
  const idle = INITIAL_ROUTED_PANE_PENDING_FOCUS;
  expect(resolvePendingFocusAction(idle, "explorer")).toBe("none");

  const railSwitch = transitionRoutedPanePendingFocus(idle, {
    appId: "contacts",
    token: 1,
    type: "rail-navigate",
  });
  expect(resolvePendingFocusAction(railSwitch, "explorer")).toBe("none");
  expect(resolvePendingFocusAction(railSwitch, "contacts")).toBe("rail-switch");

  // Stale expiration token does not clear a newer pending transition.
  const historyStep = transitionRoutedPanePendingFocus(railSwitch, {
    token: 2,
    type: "history-navigate",
  });
  expect(resolvePendingFocusAction(historyStep, "explorer")).toBe(
    "history-step",
  );
  expect(
    transitionRoutedPanePendingFocus(historyStep, {
      token: 1,
      type: "expired",
    }),
  ).toEqual(historyStep);
  expect(
    transitionRoutedPanePendingFocus(historyStep, {
      token: 2,
      type: "expired",
    }),
  ).toEqual(idle);
  expect(
    transitionRoutedPanePendingFocus(historyStep, { type: "route-settled" }),
  ).toEqual(idle);
  expect(
    transitionRoutedPanePendingFocus(railSwitch, { type: "reset" }),
  ).toEqual(idle);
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

    view = render(
      <WindowStateProvider>
        <LauncherNavigationProvider
          definition={createLauncher({
            contacts: ContactsBody,
            explorer: ExplorerBody,
            notes: NotesBody,
          })}
          mode="routed"
          routing="memory"
        >
          <RoutedPane menuIcon={<svg aria-hidden="true" />} />
        </LauncherNavigationProvider>
      </WindowStateProvider>,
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
  const restoreTablet = forceTabletRoutedTier();
  const onBack = mock(() => {});
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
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
          <div aria-label="Confirm" role="dialog">
            <button type="button">Dialog Action</button>
          </div>
          <button type="button">Plain Content Button</button>
        </div>
      );
    }

    view = renderRoutedPane({}, createLauncher({ explorer: ControlsApp }));

    const preservedTargets = [
      await view.findByRole("searchbox", { name: "Search field" }),
      view.getByRole("slider", { name: "History slider" }),
      view.getByRole("radio", { name: "Light theme" }),
      view.getByRole("tab", { name: "General" }),
      view.getByRole("button", { name: "Solo Toolbar Button" }),
      view.getByRole("separator", { name: "Column divider" }),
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
    view?.unmount();
    restoreTablet();
  }
});

test("ArrowLeft invokes Back in desktop Window and body-level ArrowLeft/ArrowRight isolate multi-pane hosts", async () => {
  const onWindowBack = mock(() => {});

  function RenderedWindows() {
    const { windows } = useWindowStateData();
    return windows.map((windowEntry) => (
      <Window key={windowEntry.id} windowId={windowEntry.id} />
    ));
  }

  function WindowHarness() {
    const { create } = useWindowActions();
    useEffect(() => {
      function SampleApp() {
        const back = useMemo(
          () => ({ label: "Back", onClick: onWindowBack }),
          [],
        );
        useWindowBackAction(back);
        return <button type="button">Window Item</button>;
      }
      create("Explorer", 0, 0, SampleApp);
    }, [create]);
    return <RenderedWindows />;
  }

  const windowView = render(
    <WindowStateProvider>
      <WindowHarness />
    </WindowStateProvider>,
  );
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
    const singleView = render(
      <WindowStateProvider>
        <LauncherNavigationProvider
          definition={TEST_LAUNCHER}
          mode="routed"
          routing="memory"
        >
          <RoutedPane menuIcon={<svg aria-hidden="true" />} />
        </LauncherNavigationProvider>
      </WindowStateProvider>,
    );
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
