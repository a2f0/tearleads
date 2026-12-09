# Start Menu And Launcher

Part of the [@tearleads/windowing](../README.md).

## Start menu

[`StartMenu`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/menu/StartMenu.tsx)
is a taskbar's start button: place it at the bar's leading edge, give it an
`icon` to show (a logo or an icon element), and the menu opens above the
button's top-left corner. Its `items` each take an `id`, `label`, optional
`icon` and `disabled`, and `onSelect`, which runs after the menu closes and
receives where the menu opened, for placing a new window near it:

```tsx
<StartMenu
  icon={<Logo />}
  items={[
    {
      icon: NotePencilIcon,
      id: "notes",
      label: "Notes",
      onSelect: ({ x }) => create("Notes", x, 80, NotesApp),
    },
  ]}
/>
```

The button is named "Menu" unless `label` says otherwise, and announces its
menu with `aria-haspopup` and `aria-expanded`. By default it is a square,
borderless control the height of the bar's controls, lit while hovered,
focused, or open ([`StartMenu.css`][start-menu-styles]). A `className` replaces
that styling, so a
host's own button styles apply alone. A menu that needs more than a list passes
`renderMenu`, which renders the open menu itself and receives its `position`
and a `close` callback. Tearleads' footer does this in
[`packages/app/src/shell/pane/footer/PaneFooter.tsx`][pane-footer].

### Start menu preferences

Wrap the desktop and routed shells in a shared provider to let users choose
which mini-apps appear in their launchers.

```tsx
<StartMenuPreferencesProvider definition={LAUNCHER} storageKey="myApp.startMenu">
  <Desktop />
</StartMenuPreferencesProvider>
```

Each mini-app can set `startMenuVisibility` in its launcher definition.
The default is `"visible"`. Use `"hidden"` to let users opt in or `"pinned"`
to keep an entry such as Settings available. The provider uses launcher order
for the default switches. It saves each choice under the host's storage key
prefix and shares changes across tabs.

[`DisplayProperties`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/display/DisplayProperties.tsx)
renders the switches and accepts `startMenuAppIds` to match a custom launcher's
eligible apps and order. `StartMenu` matches item IDs to mini-app IDs, and
[`RoutedPane`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/routed/RoutedPane.tsx)
filters its launcher links. A custom `renderMenu` can filter app entries with
`useStartMenuPreferences().isVisible`. Call `reset()` on the same preferences to
restore the host's defaults. Desktop icons, direct routes, and open windows
remain available.

## Launching mini-apps

A launcher application is a set of mini-apps, defined once and shown either in
windows on a desktop or one at a time in the routed shell. A
[`LauncherDefinition`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/launcherDefinition.ts)
lists the apps by id, the order the launchers show them in, the windows the
desktop opens on entry, and the app the routed shell shows at the root route:

```tsx
import type { LauncherDefinition } from "@tearleads/windowing";

const LAUNCHER: LauncherDefinition<"notes" | "contacts"> = {
  apps: {
    contacts: {
      createComponent: () => ContactsApp,
      icon: AddressBookIcon,
      title: "Contacts",
    },
    notes: {
      createComponent: () => NotesApp,
      icon: NoteIcon,
      iconLabel: "Quick notes",
      initialShowSidebar: false,
      title: "Notes",
    },
  },
  defaultWindowAppIds: ["contacts", "notes"],
  homeAppId: "notes",
  order: ["notes", "contacts"],
};
```

Each app's optional `iconLabel` labels its desktop icon and routed launcher
entries (both the tablet rail and mobile sheet). Omit it to use `title`.
Window chrome and the routed content heading always keep `title`; app ids,
routes, and stored desktop positions do not change. Hosts building a start
menu from the definition should use `app.iconLabel ?? app.title` for each
item's `label`, as Tearleads' start and desktop context menus do. Each app can
also declare `keyboardShortcuts` so
[`KeyboardShortcutsButton`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/KeyboardShortcutsButton.tsx)
highlights them automatically while that app is active.

`initialShowSidebar` and `initialShowStatusBar` set whether the app's new
windows open with the sidebar and the status bar shown; both default to shown,
and View toggles either afterwards. The routed shell's tablet tier honours
`initialShowSidebar`. It has no status bar toggle, so it ignores
`initialShowStatusBar` and always shows a claimed bar.

[`LauncherNavigationProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/LauncherNavigationProvider.tsx)
takes the definition and a
[`NavigationMode`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/navigationMode.ts),
and goes inside a
[`WindowStateProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowStateProvider/WindowStateProvider.tsx).
In `windowed` mode `useLauncherNavigationActions().openMiniApp({ appId })` opens
the app's window, or raises the one already open; in `routed` mode it pushes the
app's route, `/app/<app id>/…`, onto browser history, and Back and Forward walk
it. Render each window with
[`MiniAppWindow`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/MiniAppWindow.tsx),
whose `AppBoundary` slot wraps the app (for example in an error boundary).

Optional `defaultWindowAppIds` open, in order, on entering an empty windowed
desktop, including mount, so the last opens in front. Minimized windows count
as open. Closing the last window leaves it empty until the next mode entry. The
provider's `defaultWindowEnabled` defers that entry while false (e.g. hidden
workspaces). Hiding and showing an already initialized desktop preserves it,
even if empty. Omit the list to manage startup yourself; `homeAppId` only sets
the routed home.

Entering windowed mode also opens the app the browser's URL names
(`/app/<app id>/…`), in front of the default windows, so a link to an app, or
a switch from the routed shell, shows that app in either mode. An app that is
already open is raised, and routed to the URL's path if it has one. While
windowed, a browser history step to another app's URL opens that app too.
Windowed mode never changes the URL. Where several launchers share a page,
pass `routeWindowEnabled` to one: a launcher with it false at the entry skips
that URL, and does not open it when enabled later.

Pass `routing="memory"` ([`LauncherRoutingMode`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/LauncherNavigationProvider.tsx))
to isolate a launcher's routed history in memory instead of binding it to
`window.location` and `window.history`, so multiple routed shells can coexist
side by side without competing over the browser URL. Memory-routed launchers
default `routeWindowEnabled` to `false` as well. Keep `routing` stable for the
life of the provider.

A new window opens at the request's `position`, or
[`DEFAULT_MINI_APP_POSITION`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/openMiniAppWindow.ts),
at the app's `windowSize`. A host that places its apps itself passes the
provider a `placeWindow` callback. It receives each request that opens a new
window and returns a
[`MiniAppWindowPlacement`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/openMiniAppWindow.ts):
the window's `position`, in viewport pixels like the request's, its `size`,
`fitToContent` to open it fitted (see
[Geometry and input](./windows.md#geometry-and-input)), and `maximized` to open
it maximized. A field it leaves out keeps the default. Default windows, desktop
icons, and every other `openMiniApp` call open through it:

```tsx
<LauncherNavigationProvider
  definition={LAUNCHER}
  mode={mode}
  placeWindow={({ appId }) =>
    appId === "notes"
      ? { fitToContent: true, position: { x: 120, y: 40 } }
      : {}
  }
>
```

A mini-app reads and sets its own route with
[`useMiniAppRouteSegments(appId)`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/LauncherNavigationProvider.tsx),
or
[`useMiniAppRouteState`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/useMiniAppRouteState.ts)
for a parsed route: the browser route in the routed shell, its window's own
route and Back stack in a window. In `routed` mode
`useMiniAppRouteSegments(appId)` also returns an opaque `historyEntryKey`
identifying the active browser history entry (fresh on push, preserved on
replace, restored on Back and Forward; `null` in `windowed` mode), so a mini-app
can key ephemeral in-memory view state to a history entry without placing it in
the URL or `history.state`. It registers its sidebar and toolbar actions with
the window hooks, and both shells show them.

[`useNavigationMode`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/useNavigationMode.ts)
picks the mode: the user's choice from
[`NavigationModeOverrideProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/NavigationModeOverrideProvider.tsx)
(which persists it under a `storageKey`) first, while that choice suits the
screen; then a host's `forcedMode`; then `preferredMode`, which defaults to
`routed`. It follows the screen as it resizes; pass `followScreen: false` to
read the screen once, at mount.
[`NavigationModeSwitch`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/NavigationModeSwitch.tsx),
for a taskbar's corner, records that choice: given the layout showing it, it
offers the other ("Switch to iPad / mobile layout").
[`NavigationModeChoices`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/NavigationModeChoices.tsx),
for a settings page, records the same choice from a "Layout" group of radio
buttons (Windowed, iPad / mobile) with the layout showing checked, and appears
wherever the switch does. Windowed applies only where windows suit the screen:
at least 1024px wide, with a fine pointer, and not an iPad. Pass the mode to
[`useNavigationModeDocumentAttribute`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/useNavigationModeDocumentAttribute.ts),
which stamps `<html data-navigation-mode>`; the routed touch sizes key off it
(see [Styles](./appearance.md#styles)), and
[`useRoutedLayoutActive`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/useRoutedLayoutActive.ts)
reads it back.

## Desktop icons

[`DesktopIcons`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/desktop/DesktopIcons.tsx)
shows launcher apps as icons on the windowed desktop, beneath its windows.
Render it inside `LauncherNavigationProvider`, as the first child of the
positioned surface the windows lay out on, and name the apps it shows:

```tsx
const storage = createOpfsDesktopStateStorage({ fileName: "desktop.json" });

<div className="desktop-surface">
  <DesktopIcons appIds={["notes", "contacts"]} storage={storage} />
  {windows.map((entry) => (
    <MiniAppWindow key={entry.id} windowId={entry.id} />
  ))}
</div>;
```

The icons are options of a listbox named "Desktop" (`label` renames it). A
press selects an icon and a drag moves it; double-click or Enter opens its app
with `openMiniApp`, or with `onOpen` when given; arrow keys, Home, and End move
the selection. Right-click or the context-menu key offers Open, then any items
`menuItems(appId)` returns. Icons without a saved position fill the free cells
of a grid from the top-left corner, down then across.

Positions persist through a
[`DesktopStateStorage`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/desktop/desktopStateStorage.ts)
adapter, which reads and writes one JSON string, so the host chooses where it
lives:
[`createOpfsDesktopStateStorage`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/desktop/desktopStateStorage.ts)
keeps a file in the origin private file system,
[`createMemoryDesktopStateStorage`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/desktop/desktopStateStorage.ts)
keeps it in memory (the default), and a host can wrap its own store, as
Tearleads wraps each identity's encrypted blob store in
[`packages/app/src/shell/pane/shell/usePaneDesktopStateStorage.ts`][desktop-storage].
Keep the adapter stable: a new adapter reloads the layout from what it holds.
Moves made before the load finishes win and are saved with the stored layout;
when the read fails, moves stay in memory and nothing is written.

## Routed shell

`RoutedPane` is the routed shell, the iPad / phone layout: one mini-app at a
time, chosen by the route, under an app bar with Back, Forward, the app's
sidebar toggle, its title, and its toolbar actions, above a taskbar. Below 760px
([`ROUTED_TABLET_BREAKPOINT_PX`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/breakpoints.ts))
it is a phone layout whose launcher is a bottom sheet of app tiles; at or above
it, a tablet layout whose launcher is a left rail or, at the user's choice, the
same sheet. Mini-apps put their actions in the toolbar: the routed shell has no
menu bar.

The sheet opens with its search field focused, which raises a phone's software
keyboard. Typing filters the tiles by each app's label or title, best match
first: Enter opens the first match, ArrowDown moves into the tiles, ArrowUp
from their first row returns to the field, and typing on a tile carries on the
search. Escape clears a query, and a second Escape closes the sheet. While a
software keyboard is open, the sheet sits on top of it and grows into the room
above.

```tsx
<WindowStateProvider>
  <LauncherNavigationProvider definition={LAUNCHER} mode="routed">
    <RoutedPane
      AppBoundary={AppErrorBoundary}
      menuIcon={<Logo />}
      taskbarTray={<ModeSwitch />}
    />
  </LauncherNavigationProvider>
</WindowStateProvider>
```

The host fills its chrome: `menuIcon` is the taskbar's centered launcher
button, `taskbarStart` its optional leading slot (such as a pane label or peer
switcher), `taskbarTray` its end-aligned tray, `contentTop` rides above the
active app, and `renderAboveTaskbar` draws a strip above the taskbar, told
whether the phone's software keyboard is open. `appIds` narrows the apps the
launcher offers, such as to those the session may see, `className` adds host
layout classes to `.routed-pane`, `hidden` hides the shell while keeping its
subtree mounted, `launcherPlacement`
([`LauncherPlacement`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/routed/launcherPlacement.ts))
fixes the tablet tier to `"side"` or `"bottom"` without showing the placement
toggle or touching storage, and `subscribeKeyboardVisibility` reports a native
keyboard in a WebView that resizes above it (the raised launcher sheet then
fills the resized pane via CSS rather than measuring `visualViewport` insets).
Overlays that should fill the content pane rather than
the screen portal into `useRoutedPaneOverlayHost().host`. The shell sizes to the
box its host gives `.routed-pane`, as a grid item or a block with a height.
Tearleads dresses it in
[`packages/app/src/shell/layout/routed/AppRoutedPane.tsx`][app-routed-pane].

[start-menu-styles]: https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/menu/StartMenu.css
[pane-footer]: https://github.com/a2f0/tearleads/blob/main/packages/app/src/shell/pane/footer/PaneFooter.tsx
[desktop-storage]: https://github.com/a2f0/tearleads/blob/main/packages/app/src/shell/pane/shell/usePaneDesktopStateStorage.ts
[app-routed-pane]: https://github.com/a2f0/tearleads/blob/main/packages/app/src/shell/layout/routed/AppRoutedPane.tsx
