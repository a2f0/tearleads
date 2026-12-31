import { afterEach, expect, test } from "bun:test";
import { WindowingAppProvider } from "@tearleads/windowing";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { AppTestRuntimeScopeProbe } from "../../../../test/helpers/appRuntimeIdle";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  clickPaneAppMenuItem,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createPaneTestWindowingConfig } from "../../../../test/helpers/pane/paneWindowingTestProvider";
import { renderEmptyDesktop } from "../../../../test/helpers/renderEmptyDesktop";
import { DeveloperModeProvider } from "../../../providers/developer-mode/DeveloperModeProvider";
import {
  APP_WALLPAPER_SETTINGS,
  appThemeSettings,
} from "../../../theme/displaySettings";
import { APP_THEMES } from "../../../theme/themes";
import { DualPaneProvider, PaneSideProvider } from "../dual-pane";
import { PaneProvider } from "../runtime/PaneProvider";
import { Pane } from "../shell/Pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

// The pane as Layout mounts it: below the app-wide theme and wallpaper.
const THEMED_PANE_CONFIG = {
  ...createPaneTestWindowingConfig("windowed"),
  theme: appThemeSettings(APP_THEMES),
  wallpaper: APP_WALLPAPER_SETTINGS,
};

function renderThemedPane() {
  return renderEmptyDesktop(
    <WindowingAppProvider config={THEMED_PANE_CONFIG}>
      <DeveloperModeProvider>
        <DualPaneProvider>
          <PaneSideProvider side="left">
            <PaneProvider hostConfig={createTestHostConfig()}>
              <AppTestRuntimeScopeProbe />
              <Pane className="pane" />
            </PaneProvider>
          </PaneSideProvider>
        </DualPaneProvider>
      </DeveloperModeProvider>
    </WindowingAppProvider>,
  );
}

test(
  "the desktop menu opens Settings, which repaints the wallpaper",
  async () => {
    const view = renderThemedPane();
    const wallpaper = () =>
      view.container
        .querySelector(".pane-main > .desktop-wallpaper")
        ?.getAttribute("data-wallpaper");
    expect(wallpaper()).toBe("honeycomb");

    // No identity is needed: the settings are app-wide display preferences.
    await act(async () => {
      fireEvent.contextMenu(view.getByRole("application"), {
        clientX: 160,
        clientY: 160,
      });
    });
    await act(async () => {
      clickPaneAppMenuItem(view, "Settings");
    });

    // Settings opens on General; wallpapers and themes are on Desktop.
    await view.findByRole("tab", { name: "General", selected: true });
    await act(async () => {
      fireEvent.click(view.getByRole("tab", { name: "Desktop" }));
    });
    const background = await view.findByRole("group", { name: "Background" });
    const dialog = background.closest<HTMLElement>(".window");
    expect(dialog?.querySelector(".window-titlebar-title")?.textContent).toBe(
      "Settings",
    );
    expect(
      within(background)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("value")),
    ).toEqual([
      "tidal",
      "facet",
      "loom",
      "blocks",
      "honeycomb",
      "triangles",
      "plain",
    ]);

    await act(async () => {
      fireEvent.click(within(background).getByRole("radio", { name: "Tidal" }));
    });
    await waitFor(() => expect(wallpaper()).toBe("tidal"));
    expect(localStorage.getItem("tearleads.wallpaper.choice")).toBe("tidal");

    const theme = view.getByRole("group", { name: "Theme" });
    await act(async () => {
      fireEvent.click(within(theme).getByRole("radio", { name: "Dusk" }));
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dusk");
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
