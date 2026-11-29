import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  LauncherNavigationProvider,
  useLauncherNavigationActions,
} from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import {
  ScreensaverProvider,
  useScreensaver,
} from "../screensaver/ScreensaverProvider";
import { SystemTray } from "../tray/SystemTray";
import { SystemTrayProvider } from "../tray/SystemTrayProvider";
import type { SystemTrayDefinition } from "../tray/systemTrayDefinition";
import { WindowStateProvider } from "../window/WindowStateProvider";
import { KeyboardShortcutsButton } from "./KeyboardShortcutsButton";
import { KeyboardShortcutsProvider } from "./KeyboardShortcutsProvider";
import type { KeyboardShortcutsDefinition } from "./keyboardShortcuts";

const TRAY_KEY = "test.keyboard.shortcuts.tray";

function BlankApp() {
  return <p>Blank</p>;
}

const LAUNCHER: LauncherDefinition<"explorer" | "search" | "settings"> = {
  apps: {
    explorer: {
      createComponent: () => BlankApp,
      keyboardShortcuts: [
        {
          chords: [["ArrowRight"]],
          description: "Expand folder in tree",
          id: "explorer-expand",
        },
      ],
      title: "Explorer",
    },
    search: {
      createComponent: () => BlankApp,
      keyboardShortcuts: [
        {
          chords: [["ArrowDown"]],
          description: "Jump into search results",
          id: "search-results",
        },
      ],
      title: "Search",
    },
    settings: {
      createComponent: () => BlankApp,
      title: "Settings",
    },
  },
  defaultWindowAppIds: ["explorer"],
  homeAppId: "explorer",
  order: ["explorer", "search", "settings"],
};

const HOST_SHORTCUTS: KeyboardShortcutsDefinition = {
  includeWindowingDefaults: true,
  sections: [
    {
      id: "host-lists",
      shortcuts: [
        {
          chords: [["Enter"], ["Space"]],
          description: "Open focused item",
          id: "host-open",
        },
      ],
      title: "Lists",
    },
  ],
};

function LauncherControls() {
  const { openMiniApp } = useLauncherNavigationActions();
  return (
    <div>
      <button onClick={() => openMiniApp({ appId: "search" })} type="button">
        Open Search
      </button>
      <button onClick={() => openMiniApp({ appId: "settings" })} type="button">
        Open Settings
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(TRAY_KEY);
  window.history.replaceState(null, "", "/");
});

test("opens on click, displays active mini-app and host sections, and tracks active window changes", () => {
  const view = render(
    <KeyboardShortcutsProvider definition={HOST_SHORTCUTS}>
      <WindowStateProvider>
        <LauncherNavigationProvider definition={LAUNCHER} mode="windowed">
          <section role="application">
            <LauncherControls />
            <KeyboardShortcutsButton />
          </section>
        </LauncherNavigationProvider>
      </WindowStateProvider>
    </KeyboardShortcutsProvider>,
  );

  const button = view.getByRole("button", { name: "Keyboard shortcuts" });
  expect(button.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");

  const dialog = view.getByRole("dialog", { name: "Keyboard Shortcuts" });
  expect(within(dialog).getByText("Explorer")).toBeDefined();
  expect(within(dialog).getByText("Current app")).toBeDefined();
  expect(within(dialog).getByText("Expand folder in tree")).toBeDefined();
  expect(within(dialog).getByText("Panes & Navigation")).toBeDefined();
  expect(within(dialog).getByText("Chrome & Menus")).toBeDefined();
  expect(within(dialog).getByText("Lists")).toBeDefined();
  expect(within(dialog).getByText("Open focused item")).toBeDefined();
  expect(within(dialog).getByText("Go back")).toBeDefined();
  expect(within(dialog).queryByText("Go back or forward")).toBeNull();

  // Clicking the trigger while open toggles it closed cleanly.
  fireEvent.mouseDown(button);
  fireEvent.click(button);
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
  expect(button.getAttribute("aria-expanded")).toBe("false");

  // Switching the frontmost window updates the active-app shortcuts section.
  fireEvent.click(view.getByRole("button", { name: "Open Search" }));
  fireEvent.click(button);
  const updatedDialog = view.getByRole("dialog", {
    name: "Keyboard Shortcuts",
  });
  expect(within(updatedDialog).getByText("Search")).toBeDefined();
  expect(
    within(updatedDialog).getByText("Jump into search results"),
  ).toBeDefined();
  expect(within(updatedDialog).queryByText("Expand folder in tree")).toBeNull();

  // Opening an app without app-specific shortcuts omits the Current app card.
  fireEvent.click(view.getByRole("button", { name: "Open Settings" }));
  expect(within(updatedDialog).queryByText("Current app")).toBeNull();
});

test("uses routed mode shortcuts and defaults to homeAppId on the root route", () => {
  const view = render(
    <KeyboardShortcutsProvider definition={HOST_SHORTCUTS}>
      <WindowStateProvider>
        <LauncherNavigationProvider definition={LAUNCHER} mode="routed">
          <section role="application">
            <KeyboardShortcutsButton />
          </section>
        </LauncherNavigationProvider>
      </WindowStateProvider>
    </KeyboardShortcutsProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Keyboard shortcuts" }));
  const dialog = view.getByRole("dialog", { name: "Keyboard Shortcuts" });
  expect(within(dialog).getByText("Explorer")).toBeDefined();
  expect(within(dialog).getByText("Go back or forward")).toBeDefined();
  expect(
    within(dialog).queryByText("Select and open desktop icons"),
  ).toBeNull();
});

test("toggles with ? outside inputs, restores prior focus on Escape, and isolates split panes", () => {
  const view = render(
    <KeyboardShortcutsProvider definition={HOST_SHORTCUTS}>
      <section data-testid="pane-1" role="application">
        <button type="button">Pane 1 Focus</button>
        <input aria-label="Pane 1 Filter" type="text" />
        <KeyboardShortcutsButton />
      </section>
      <section data-testid="pane-2" role="application">
        <button type="button">Pane 2 Focus</button>
        <KeyboardShortcutsButton />
      </section>
    </KeyboardShortcutsProvider>,
  );

  const filterInput = view.getByRole("textbox", { name: "Pane 1 Filter" });
  filterInput.focus();
  fireEvent.keyDown(filterInput, { key: "?" });
  expect(view.queryByRole("dialog")).toBeNull();

  const pane1Button = view.getByRole("button", { name: "Pane 1 Focus" });
  pane1Button.focus();
  fireEvent.keyDown(pane1Button, { key: "?" });

  const dialogs = view.getAllByRole("dialog", { name: "Keyboard Shortcuts" });
  expect(dialogs).toHaveLength(1);
  const dialog = dialogs[0];
  if (!dialog) {
    throw new Error("Expected a keyboard shortcuts dialog.");
  }
  expect(document.activeElement).toBe(dialog);

  // Tabbing past the Close button closes the popover, restores focus to the
  // prior element, and prevents Tab from advancing past it when opened via ?.
  const closeButton = within(dialog).getByRole("button", {
    name: "Close keyboard shortcuts",
  });
  closeButton.focus();
  const tabEvent = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  fireEvent(closeButton, tabEvent);
  expect(tabEvent.defaultPrevented).toBe(true);
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(pane1Button);

  // Reopen via ? and close with Escape, restoring focus to Pane 1 Focus.
  fireEvent.keyDown(pane1Button, { key: "?" });
  expect(
    view.getByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toBeDefined();

  // Moving focus into Pane 2 without clicking and pressing ? closes Pane 1's
  // popover so only a single shortcuts popover is open at any time.
  const pane2Button = view.getByRole("button", { name: "Pane 2 Focus" });
  pane2Button.focus();
  fireEvent.keyDown(pane2Button, { key: "?" });
  expect(
    view.getAllByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toHaveLength(1);
  expect(
    within(view.getByTestId("pane-1"))
      .getByRole("button", { name: "Keyboard shortcuts" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(
    within(view.getByTestId("pane-2"))
      .getByRole("button", { name: "Keyboard shortcuts" })
      .getAttribute("aria-expanded"),
  ).toBe("true");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(pane2Button);

  // Pressing ? on document.body targets the pane that last held focus (Pane 2).
  pane2Button.blur();
  fireEvent.keyDown(document.body, { key: "?" });
  expect(
    view.getAllByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toHaveLength(1);
  expect(
    within(view.getByTestId("pane-2"))
      .getByRole("button", { name: "Keyboard shortcuts" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    within(view.getByTestId("pane-1"))
      .getByRole("button", { name: "Keyboard shortcuts" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
});

test("renders hints distinctly from keycaps and exposes visually hidden key labels", () => {
  const view = render(
    <KeyboardShortcutsButton
      definition={{
        includeWindowingDefaults: false,
        sections: [
          {
            id: "a11y",
            shortcuts: [
              {
                chords: [["Alt", "ArrowLeft"]],
                description: "Go back",
                id: "back",
              },
              {
                chords: [["Type"]],
                description: "Filter options",
                id: "filter",
              },
            ],
            title: "Accessibility",
          },
        ],
      }}
    />,
  );

  fireEvent.click(view.getByRole("button", { name: "Keyboard shortcuts" }));
  const dialog = view.getByRole("dialog", { name: "Keyboard Shortcuts" });
  const srOnly = dialog.querySelector(".keyboard-shortcuts-sr-only");
  expect(srOnly?.textContent).toBe("Left arrow");
  const hint = dialog.querySelector(".keyboard-shortcuts-hint-token");
  expect(hint?.textContent).toBe("Type to filter");
  expect(hint?.tagName).toBe("SPAN");
});

test("closes its popover when right-clicked inside SystemTray so the tray menu takes over", () => {
  const trayDef: SystemTrayDefinition<"keyboard-shortcuts"> = {
    apps: {
      "keyboard-shortcuts": {
        component: KeyboardShortcutsButton,
        title: "Keyboard Shortcuts",
      },
    },
    order: ["keyboard-shortcuts"],
  };

  const view = render(
    <SystemTrayProvider definition={trayDef} storageKey={TRAY_KEY}>
      <SystemTray />
    </SystemTrayProvider>,
  );

  const trigger = view.getByRole("button", { name: "Keyboard shortcuts" });
  fireEvent.click(trigger);
  expect(
    view.getByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toBeDefined();

  fireEvent.contextMenu(trigger);
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
  expect(
    view.getByRole("button", { name: "Disable Keyboard Shortcuts" }),
  ).toBeDefined();
});

test("closes when the screensaver activates and ignores ? while it runs", () => {
  function ScreensaverControls() {
    const { start } = useScreensaver();
    return (
      <button onClick={start} type="button">
        Start Screensaver
      </button>
    );
  }

  const view = render(
    <ScreensaverProvider screensaver={BlankApp}>
      <section role="application">
        <ScreensaverControls />
        <KeyboardShortcutsButton />
      </section>
    </ScreensaverProvider>,
  );

  const button = view.getByRole("button", { name: "Keyboard shortcuts" });
  fireEvent.click(button);
  expect(
    view.getByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toBeDefined();

  fireEvent.click(view.getByRole("button", { name: "Start Screensaver" }));
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();

  fireEvent.keyDown(document.body, { key: "?" });
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
});

test("renders nothing when no shortcuts are configured", () => {
  const view = render(
    <KeyboardShortcutsButton
      definition={{ includeWindowingDefaults: false, sections: [] }}
    />,
  );
  expect(view.container.querySelector("button")).toBeNull();
});
