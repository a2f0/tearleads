# App Configuration

Part of the [@tearleads/windowing](../README.md).

An application built on this package is a set of mini-apps, the layouts it
shows them in, how its windows open, and the display preferences its user can
change. A
[`WindowingAppConfig`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/app/windowingAppConfig.ts)
describes all of that in one object, so two deployments of one app (a product
and its demo, say) differ by a few fields rather than by a second provider tree.

```tsx
import type { WindowingAppConfig } from "@tearleads/windowing";

const NOTES_APP: WindowingAppConfig<NoteAppId, ThemeId, TrayAppId> = {
  keyboardShortcuts: NOTES_SHORTCUTS,
  launcher: NOTES_LAUNCHER,
  navigation: { preferredMode: "windowed", storageKey: "notes.layout" },
  startMenu: { storageKey: "notes.startMenu" },
  theme: {
    defaultTheme: { dark: "dark", light: "light" },
    storageKey: "notes.theme",
    themes: NOTES_THEMES,
  },
  tray: { definition: NOTES_TRAY, storageKey: "notes.tray" },
  wallpaper: { storageKey: "notes.wallpaper", wallpapers: NOTES_WALLPAPERS },
  windows: { maximized: true },
};

const NOTES_DEMO: WindowingAppConfig<NoteAppId, ThemeId, TrayAppId> = {
  ...NOTES_APP,
  tray: { ...NOTES_APP.tray, defaults: { layout: false } },
};
```

Define a config once, outside render, or memoize it: the providers it mounts
compare its sections by identity.

## Sections

- **`launcher`** (required): the
  [`LauncherDefinition`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/launcherDefinition.ts)
  of the app's mini-apps (see
  [Launching mini-apps](./launcher.md#launching-mini-apps)). The start menu's
  preferences list its apps, and each launcher opens them.
- **`navigation`** (required): how the app picks its layout, and the
  `storageKey` the user's layout choice persists under. `preferredMode` is the
  layout when nothing forces one (default `routed`), and `forcedMode` a layout
  the host fixes, which yields only to the user's choice. Windowed applies only
  where windows suit the screen. The layout follows the screen as it resizes,
  unless `followScreen` is false: then it reads the screen once, at mount, so a
  resize never remounts the app's windows, and only the user's switch changes
  the layout.
- **`windows`**: how new windows open in the windowed layout. `maximized`
  opens every new window maximized, and `placeWindow` places each one, as the
  launcher's `placeWindow` does; a field it returns wins over `maximized`.
- **`theme`** and **`wallpaper`**: the [themes](./appearance.md#themes) and
  [wallpapers](./appearance.md#wallpapers-and-display-properties) the app
  offers, its defaults, and where the user's choices persist.
- **`startMenu`**: where the user's
  [start menu choices](./launcher.md#start-menu-preferences) persist.
- **`tray`**: the [system tray](./appearance.md#system-tray)'s apps and where
  the user's choices persist. `defaults` overrides apps' `defaultEnabled` for
  this config, so a demo can start with the layout switch off while the product
  starts with it on. A user's own choice still wins over either.
- **`keyboardShortcuts`**: the app's
  [shortcut sections](./appearance.md#keyboard-shortcuts).

Leave a section out and its provider is not mounted: a desktop without a
wallpaper section draws none, for example.

## Mounting an app

[`WindowingAppProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/app/WindowingAppProvider.tsx)
mounts the config's providers once, above every desktop and routed shell that
shares them, picks the layout, and stamps it on `<html data-navigation-mode>`.
Inside it, each
[`WindowingAppLauncher`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/app/WindowingAppLauncher.tsx)
is one desktop or routed shell: its window state and a launcher of the config's
mini-apps in the app's layout, opening windows as `windows` says.
[`useWindowingApp()`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/app/WindowingAppProvider.tsx)
returns the config and the layout showing:

```tsx
import {
  RoutedPane,
  useWindowingApp,
  WindowingAppLauncher,
  WindowingAppProvider,
} from "@tearleads/windowing";

function NotesDesktop() {
  const { mode } = useWindowingApp();
  return mode === "routed" ? (
    <RoutedPane taskbarTray={<NotesTray />} />
  ) : (
    <>
      <NotesSurface />
      <NotesTaskbar />
    </>
  );
}

<WindowingAppProvider config={NOTES_APP}>
  <WindowingAppLauncher>
    <NotesDesktop />
  </WindowingAppLauncher>
</WindowingAppProvider>;
```

A host with several panes mounts one launcher per pane under the one
provider, so every pane shares the theme, tray, and layout choice while each
keeps its own windows. A launcher's `definition` replaces the config's
mini-apps for that pane, such as with another `homeAppId`;
`defaultWindowEnabled` defers its default windows while the pane is hidden,
and `routeWindowEnabled` picks the one launcher that opens the app the URL
names.

Hosts that need a provider between these, or another arrangement, can still
compose
[`ThemeProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeProvider.tsx),
[`SystemTrayProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/SystemTrayProvider.tsx),
[`LauncherNavigationProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/LauncherNavigationProvider.tsx),
and the rest directly.
