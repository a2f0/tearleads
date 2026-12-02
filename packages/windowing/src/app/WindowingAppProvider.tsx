import { type PropsWithChildren, type ReactNode, useMemo } from "react";
import { createRequiredContext } from "../createRequiredContext";
import { KeyboardShortcutsProvider } from "../keyboard/KeyboardShortcutsProvider";
import {
  NavigationModeOverrideProvider,
  useNavigationModeOverride,
} from "../launcher/NavigationModeOverrideProvider";
import type { NavigationMode } from "../launcher/navigationMode";
import { useNavigationMode } from "../launcher/useNavigationMode";
import { useNavigationModeDocumentAttribute } from "../launcher/useNavigationModeDocumentAttribute";
import { StartMenuPreferencesProvider } from "../menu/StartMenuPreferencesProvider";
import { ThemeProvider } from "../theme/ThemeProvider";
import { SystemTrayProvider } from "../tray/SystemTrayProvider";
import { WallpaperProvider } from "../wallpaper/WallpaperProvider";
import {
  applyTrayDefaults,
  type WindowingAppConfig,
} from "./windowingAppConfig";

interface WindowingAppContextValue {
  config: WindowingAppConfig;
  /** The layout showing: the user's choice, else the host's. */
  mode: NavigationMode;
}

const windowingAppContext = createRequiredContext<WindowingAppContextValue>(
  "useWindowingApp must be used within a WindowingAppProvider",
);

function WindowingAppMode({
  children,
  config,
}: PropsWithChildren<{ config: WindowingAppConfig }>) {
  const { override } = useNavigationModeOverride();
  const { followScreen, forcedMode, preferredMode } = config.navigation;
  const mode = useNavigationMode({
    followScreen,
    forcedMode,
    override,
    preferredMode,
  });
  useNavigationModeDocumentAttribute(mode);
  const value = useMemo(() => ({ config, mode }), [config, mode]);
  return (
    <windowingAppContext.context.Provider value={value}>
      {children}
    </windowingAppContext.context.Provider>
  );
}

interface WindowingAppProviderProps<
  AppId extends string,
  ThemeId extends string,
  TrayAppId extends string,
  WallpaperId extends string,
> extends PropsWithChildren {
  config: WindowingAppConfig<AppId, ThemeId, TrayAppId, WallpaperId>;
}

/**
 * Mounts one app's display preferences and layout once, above every desktop
 * and routed shell that shares them: its theme, wallpaper, start menu, system
 * tray, keyboard shortcuts, and the user's layout choice, from one
 * {@link WindowingAppConfig}. It picks the layout, stamps it on
 * `<html data-navigation-mode>`, and {@link useWindowingApp} reads it back.
 * Render each desktop or routed shell inside a {@link WindowingAppLauncher}.
 */
export function WindowingAppProvider<
  AppId extends string,
  ThemeId extends string,
  TrayAppId extends string,
  WallpaperId extends string,
>({
  children,
  config,
}: WindowingAppProviderProps<AppId, ThemeId, TrayAppId, WallpaperId>) {
  const { keyboardShortcuts, launcher, startMenu, theme, tray, wallpaper } =
    config;
  const trayDefinition = useMemo(() => tray && applyTrayDefaults(tray), [tray]);

  let content: ReactNode = (
    <NavigationModeOverrideProvider storageKey={config.navigation.storageKey}>
      <WindowingAppMode config={config}>{children}</WindowingAppMode>
    </NavigationModeOverrideProvider>
  );
  if (keyboardShortcuts) {
    content = (
      <KeyboardShortcutsProvider definition={keyboardShortcuts}>
        {content}
      </KeyboardShortcutsProvider>
    );
  }
  if (tray && trayDefinition) {
    content = (
      <SystemTrayProvider
        definition={trayDefinition}
        storageKey={tray.storageKey}
      >
        {content}
      </SystemTrayProvider>
    );
  }
  if (startMenu) {
    content = (
      <StartMenuPreferencesProvider
        definition={launcher}
        storageKey={startMenu.storageKey}
      >
        {content}
      </StartMenuPreferencesProvider>
    );
  }
  if (wallpaper) {
    content = (
      <WallpaperProvider
        defaultWallpaper={wallpaper.defaultWallpaper}
        storageKey={wallpaper.storageKey}
        wallpapers={wallpaper.wallpapers}
      >
        {content}
      </WallpaperProvider>
    );
  }
  if (theme) {
    content = (
      <ThemeProvider
        defaultTheme={theme.defaultTheme}
        storageKey={theme.storageKey}
        themes={theme.themes}
      >
        {content}
      </ThemeProvider>
    );
  }
  return content;
}

/** The nearest {@link WindowingAppProvider}'s config and layout. */
export const useWindowingApp = windowingAppContext.useRequired;
