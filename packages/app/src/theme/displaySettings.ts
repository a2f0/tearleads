import type { ThemeDefinition, WindowingAppConfig } from "@tearleads/windowing";
import type { ThemeId } from "./themes";
import {
  APP_WALLPAPERS,
  DEFAULT_WALLPAPER,
  type WallpaperId,
} from "./wallpapers";
import "./wallpapers.css";

// The theme and wallpaper sections of the app's windowing config (see
// shell/layout/appWindowingConfig.ts). Both are display preferences rather
// than per-identity data, so each persists once for the app, and every pane
// shows the one choice.

type AppThemeSettings = NonNullable<
  WindowingAppConfig<string, ThemeId>["theme"]
>;
type AppWallpaperSettings = NonNullable<
  WindowingAppConfig<string, string, string, WallpaperId>["wallpaper"]
>;

// Written only when the user explicitly picks a theme, so its presence is an
// unambiguous record of intent.
const THEME_CHOICE_STORAGE_KEY = "tearleads.theme.choice";

// Until the user picks a theme, the app follows the OS preference, live.
const OS_THEME = { dark: "dark", light: "light" } as const;

const WALLPAPER_CHOICE_STORAGE_KEY = "tearleads.wallpaper.choice";

/** The host profile's themes (see AppHostProfile.themes), following the OS. */
export function appThemeSettings(
  themes: readonly ThemeDefinition<ThemeId>[],
): AppThemeSettings {
  return {
    defaultTheme: OS_THEME,
    storageKey: THEME_CHOICE_STORAGE_KEY,
    themes,
  };
}

export const APP_WALLPAPER_SETTINGS: AppWallpaperSettings = {
  defaultWallpaper: DEFAULT_WALLPAPER,
  storageKey: WALLPAPER_CHOICE_STORAGE_KEY,
  wallpapers: APP_WALLPAPERS,
};
