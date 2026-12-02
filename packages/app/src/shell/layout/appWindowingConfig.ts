import type { WindowingAppConfig } from "@tearleads/windowing";
import { APP_KEYBOARD_SHORTCUTS } from "../../components/mini-app/keyboard/appKeyboardShortcuts";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { MINI_APP_LAUNCHER } from "../../mini-apps/registry";
import type { MiniAppId } from "../../mini-apps/types";
import {
  APP_WALLPAPER_SETTINGS,
  appThemeSettings,
} from "../../theme/displaySettings";
import type { ThemeId } from "../../theme/themes";
import { TRAY_APPS, type TrayAppId } from "../../tray-apps/registry";

type AppWindowingConfig = WindowingAppConfig<MiniAppId, ThemeId, TrayAppId>;

/**
 * The app as the windowing package mounts it: its mini-apps, the host's
 * layout and window settings, and the display preferences every pane shares,
 * each persisted once for the app. The host profile picks the per-deployment
 * parts: the preferred layout, themes, tray defaults, and window settings.
 */
export function createAppWindowingConfig({
  navigationMode,
  profile,
}: AppHostConfig): AppWindowingConfig {
  return {
    keyboardShortcuts: APP_KEYBOARD_SHORTCUTS,
    launcher: MINI_APP_LAUNCHER,
    navigation: {
      forcedMode: navigationMode,
      preferredMode: profile.preferredNavigationMode,
      // Where the lower-right windowed/routed switch keeps the user's choice.
      storageKey: "tearleads.navigation.mode",
    },
    startMenu: { storageKey: "tearleads.startMenu.visibility" },
    theme: appThemeSettings(profile.themes),
    tray: {
      defaults: profile.trayDefaults,
      definition: TRAY_APPS,
      storageKey: "tearleads.tray.disabled",
    },
    wallpaper: APP_WALLPAPER_SETTINGS,
    windows: profile.windows,
  };
}
