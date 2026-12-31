import { afterEach, expect, test } from "bun:test";
import {
  DisplayProperties,
  KeyboardShortcutsProvider,
  LauncherNavigationProvider,
  useLauncherNavigationActions,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  getPaneRoot,
  renderDualPane,
} from "../../../test/helpers/dual-pane/dualPaneCore";
import {
  cleanupPaneTestEnvironment,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { APP_KEYBOARD_SHORTCUTS } from "../../components/mini-app/keyboard/appKeyboardShortcuts";
import { MINI_APP_LAUNCHER } from "../../mini-apps/registry";
import type { MiniAppId } from "../../mini-apps/types";
import { KeyboardShortcutsTrayApp } from "./KeyboardShortcutsTrayApp";

// Where the pane test providers (AppLayoutTestProviders) keep tray choices.
const TRAY_STORAGE_KEY = "test.tray.disabled";

afterEach(cleanupPaneTestEnvironment);

test("Keyboard Shortcuts starts off, opens shared shortcuts once enabled in Settings, and toggles", () => {
  const view = renderPane({ children: <DisplayProperties /> });

  const toggle = view.getByRole("switch", { name: "Keyboard Shortcuts" });
  expect(toggle).toHaveProperty("checked", false);
  expect(view.queryByRole("button", { name: "Keyboard shortcuts" })).toBeNull();
  // The tray button listens for ?, so the key does nothing while it is off.
  fireEvent.keyDown(document.body, { key: "?" });
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();

  // Turning it on in Settings brings the tray button up immediately, and ?
  // with it.
  fireEvent.click(toggle);
  expect(toggle).toHaveProperty("checked", true);
  const trigger = view.getByRole("button", { name: "Keyboard shortcuts" });
  fireEvent.keyDown(document.body, { key: "?" });
  expect(
    view.getByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toBeDefined();
  fireEvent.keyDown(document.body, { key: "?" });
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
  fireEvent.click(trigger);

  const dialog = view.getByRole("dialog", { name: "Keyboard Shortcuts" });
  expect(within(dialog).getByText("Panes & Navigation")).toBeDefined();
  expect(within(dialog).getByText("Chrome & Menus")).toBeDefined();
  expect(within(dialog).getByText("Lists, Tables & Grids")).toBeDefined();
  expect(within(dialog).getByText("Sidebars, Tabs & Pickers")).toBeDefined();

  // Escape closes the popover and restores focus to the tray button.
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Disabling via context menu closes the popover, hides the button, and syncs Settings.
  fireEvent.click(trigger);
  fireEvent.contextMenu(trigger);
  expect(view.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: "Disable Keyboard Shortcuts" }),
  );
  expect(view.queryByRole("button", { name: "Keyboard shortcuts" })).toBeNull();
  expect(toggle).toHaveProperty("checked", false);

  // Re-enabling via Settings brings it back immediately.
  fireEvent.click(toggle);
  expect(
    view.getByRole("button", { name: "Keyboard shortcuts" }),
  ).toBeDefined();
});

test("tracks the active mini-app's declared keyboard shortcuts across MINI_APP_LAUNCHER apps", () => {
  function AppSwitchControls() {
    const { openMiniApp } = useLauncherNavigationActions();
    const apps: ReadonlyArray<MiniAppId> = [
      "explorer",
      "search",
      "notes",
      "contacts",
      "display-properties",
    ];
    return (
      <div>
        {apps.map((appId) => (
          <button
            key={appId}
            onClick={() => openMiniApp({ appId })}
            type="button"
          >
            {`Open ${appId}`}
          </button>
        ))}
      </div>
    );
  }

  const view = render(
    <KeyboardShortcutsProvider definition={APP_KEYBOARD_SHORTCUTS}>
      <WindowStateProvider>
        <LauncherNavigationProvider
          definition={MINI_APP_LAUNCHER}
          mode="windowed"
        >
          <section role="application">
            <AppSwitchControls />
            <KeyboardShortcutsTrayApp />
          </section>
        </LauncherNavigationProvider>
      </WindowStateProvider>
    </KeyboardShortcutsProvider>,
  );

  const trigger = view.getByRole("button", { name: "Keyboard shortcuts" });
  fireEvent.click(trigger);

  // Explorer opens by default via MINI_APP_LAUNCHER.defaultWindowAppIds.
  const dialog = view.getByRole("dialog", { name: "Keyboard Shortcuts" });
  expect(within(dialog).getByText("Explorer")).toBeDefined();
  expect(within(dialog).getByText("Current app")).toBeDefined();
  expect(
    within(dialog).getByText(
      "Expand folder, move to first child, or enter content pane",
    ),
  ).toBeDefined();

  // Switching to Search updates the Current app section to Search's shortcuts.
  fireEvent.click(view.getByRole("button", { name: "Open search" }));
  expect(within(dialog).getByText("Search")).toBeDefined();
  expect(
    within(dialog).getByText(
      "Move between the search box and matching results",
    ),
  ).toBeDefined();

  // Switching to Notes updates to Notes' shortcuts.
  fireEvent.click(view.getByRole("button", { name: "Open notes" }));
  expect(within(dialog).getByText("Notes")).toBeDefined();
  expect(
    within(dialog).getByText("Jump from the notes list into the editor"),
  ).toBeDefined();

  // Switching to Settings (no app-specific shortcuts) omits the Current app card.
  fireEvent.click(
    view.getByRole("button", { name: "Open display-properties" }),
  );
  expect(within(dialog).queryByText("Current app")).toBeNull();
  cleanup();
});

test("pressing ? inside one split pane opens only a single shortcuts popover", () => {
  localStorage.setItem(
    TRAY_STORAGE_KEY,
    JSON.stringify([{ enabled: "keyboard-shortcuts" }]),
  );
  const view = renderDualPane({
    autoProvisionLeft: false,
    autoProvisionRight: false,
  });
  const left = within(getPaneRoot(view, "left"));
  const leftTrigger = left.getByRole("button", { name: "Keyboard shortcuts" });

  leftTrigger.focus();
  fireEvent.keyDown(leftTrigger, { key: "?" });

  expect(
    view.getAllByRole("dialog", { name: "Keyboard Shortcuts" }),
  ).toHaveLength(1);
});
