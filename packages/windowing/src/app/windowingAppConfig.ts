import type { KeyboardShortcutsDefinition } from "../keyboard/keyboardShortcuts";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import type { NavigationMode } from "../launcher/navigationMode";
import type { PlaceMiniAppWindow } from "../launcher/openMiniAppWindow";
import type { DefaultTheme, ThemeDefinition } from "../theme/themes";
import type { SystemTrayDefinition } from "../tray/systemTrayDefinition";
import type { WallpaperDefinition } from "../wallpaper/wallpapers";

/** How the app picks its layout, and where the user's choice persists. */
export interface WindowingAppNavigation {
  /**
   * Whether the layout follows the screen as it resizes and its pointer as it
   * changes. Defaults to true. False reads the screen once, at mount, so a
   * resize never switches the layout, which remounts every app; the user's
   * layout switch still does.
   */
  followScreen?: boolean | undefined;
  /** A layout the host fixes. It yields only to the user's own choice. */
  forcedMode?: NavigationMode | undefined;
  /** The layout when nothing forces one. Defaults to `routed`. */
  preferredMode?: NavigationMode | undefined;
  /** Where the user's layout choice persists in localStorage. */
  storageKey: string;
}

/** How the launcher opens new windows in the windowed layout. */
export interface WindowingAppWindows {
  /** Opens every new window maximized. */
  maximized?: boolean | undefined;
  /**
   * Places each new window, as `LauncherNavigationProvider`'s `placeWindow`.
   * A field it returns wins over `maximized`.
   */
  placeWindow?: PlaceMiniAppWindow | undefined;
}

/**
 * The system tray's apps, where the user's choices persist, and this host's
 * defaults: `defaults` overrides an app's `defaultEnabled`, so one tray
 * definition can serve hosts that start with different apps on.
 */
export interface WindowingAppTray<TrayAppId extends string = string> {
  defaults?: Readonly<Partial<Record<TrayAppId, boolean>>> | undefined;
  definition: SystemTrayDefinition<TrayAppId>;
  storageKey: string;
}

/**
 * One application built on the windowing package: its mini-apps, layouts,
 * window behavior, and the display preferences the user can change. Mount it
 * with {@link WindowingAppProvider}; each section it leaves out mounts no
 * provider. Define it once, outside render, or memoize it.
 */
export interface WindowingAppConfig<
  AppId extends string = string,
  ThemeId extends string = string,
  TrayAppId extends string = string,
  WallpaperId extends string = string,
> {
  /** The app's shortcut sections, for `KeyboardShortcutsButton`. */
  keyboardShortcuts?: KeyboardShortcutsDefinition | undefined;
  /**
   * The app's mini-apps. The start menu's preferences list them, and each
   * {@link WindowingAppLauncher} opens them unless it is given its own.
   */
  launcher: LauncherDefinition<AppId>;
  navigation: WindowingAppNavigation;
  /** Where the user's start menu choices persist. */
  startMenu?: { storageKey: string } | undefined;
  theme?:
    | {
        defaultTheme: DefaultTheme<ThemeId>;
        storageKey: string;
        themes: readonly ThemeDefinition<ThemeId>[];
      }
    | undefined;
  tray?: WindowingAppTray<TrayAppId> | undefined;
  wallpaper?:
    | {
        defaultWallpaper?: WallpaperId | undefined;
        storageKey: string;
        wallpapers: readonly WallpaperDefinition<WallpaperId>[];
      }
    | undefined;
  windows?: WindowingAppWindows | undefined;
}

/** The tray definition with the host's `defaults` applied. */
export function applyTrayDefaults({
  defaults,
  definition,
}: WindowingAppTray): SystemTrayDefinition {
  if (!defaults) {
    return definition;
  }
  const apps = Object.fromEntries(
    Object.entries(definition.apps).map(([id, app]) => {
      const enabled = Object.hasOwn(defaults, id) ? defaults[id] : undefined;
      return [
        id,
        typeof enabled === "boolean"
          ? { ...app, defaultEnabled: enabled }
          : app,
      ];
    }),
  );
  return { apps, order: definition.order };
}

/** The launcher's `placeWindow` for the host's window settings. */
export function resolveWindowPlacement(
  windows: WindowingAppWindows | undefined,
): PlaceMiniAppWindow | undefined {
  const placeWindow = windows?.placeWindow;
  if (!windows?.maximized) {
    return placeWindow;
  }
  return (request) => ({ maximized: true, ...placeWindow?.(request) });
}
