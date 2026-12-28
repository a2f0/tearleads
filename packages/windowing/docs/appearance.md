# Themes, Wallpapers, And Styles

Part of the [@tearleads/windowing](../README.md).

## Themes

A host offers its own color themes.
[`ThemeProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeProvider.tsx)
takes them as a list of `{ id, label, scheme }`, the scheme `light` or `dark`,
and stamps the active one as `<html data-theme>` and `<html data-theme-scheme>`.
The host styles each theme with a block of the design tokens (see
[Styles](#styles)):

```tsx
const THEMES: readonly ThemeDefinition<"paper" | "ink">[] = [
  { id: "paper", label: "Paper", scheme: "light" },
  { id: "ink", label: "Ink", scheme: "dark" },
];

<ThemeProvider
  defaultTheme={{ dark: "ink", light: "paper" }}
  storageKey="notes.theme"
  themes={THEMES}
>
  <Desktop />
  <ThemeSwitch />
</ThemeProvider>;
```

```css
:root[data-theme="ink"] {
  --color-dark: #e5e5e5;
  --color-light: #161616;
}
```

`defaultTheme`, the theme until the user picks one, is an id or an id per OS
color scheme, followed live. The choice persists under `storageKey`; a stored
id the host no longer offers counts as none, and a default it does not offer
falls back to its first theme. Define the list once, outside render.

[`ThemeSwitch`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeSwitch.tsx),
for a taskbar's corner, moves to the next theme in order, wrapping, and names it
("Switch to Ink theme"). It renders nothing outside a provider or for a single
theme. It draws a half-filled square unless given an `icon`, and is styled as
[`NavigationModeSwitch`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/NavigationModeSwitch.tsx)
unless given a `className`.
[`useTheme`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeProvider.tsx)
reads the active and next themes and the list, and sets a theme by id;
[`useOptionalTheme`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeProvider.tsx)
returns `null` outside a provider.

Mount one provider above everything themed. It stamps the attributes before
the browser paints and removes them on unmount; under a dark scheme,
[`tokens.css`][tokens] sets `color-scheme: dark`. Tearleads sets its themes per
host profile in [`packages/app/src/host/AppHostConfig.ts`][host-profile].

A host with no windows, such as a static site, can import `ThemeProvider`,
`ThemeSwitch`, the theme hooks, their types, and the switch's
`ThemeInvertIcon` from `@tearleads/windowing/theme`. That entry leaves out the
window chrome and its stylesheets, which the package entry imports.

## Wallpapers and Display Properties

A host offers its own desktop wallpapers. A
[`WallpaperDefinition`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/wallpapers.ts)
is `{ id, label, tile?, base?, ink? }`: `tile` is one cell of a repeating
pattern, as SVG markup with its `width` and `height` in CSS pixels. The tile's
SVG is a mask rather than a picture: opaque shapes paint the ink, translucent
ones (`fill-opacity`) a share of it, and the base shows elsewhere. Unless a
wallpaper names its colors, they come from the theme, resolved on the
wallpaper's own element: the `--desktop-wallpaper-base` and
`--desktop-wallpaper-ink` tokens where a host sets them, else the desk color
(`--desktop-background`, then `--color-light`) under a faint wash of
`--color-dark`. So one tile suits every theme. A wallpaper without a tile is its
base alone.

The package ships quiet tessellations to choose from:
[`BLOCKS_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts),
[`HONEYCOMB_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts),
[`TRIANGLES_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts),
[`HARLEQUIN_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts),
[`CHEVRON_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts),
and
[`PLAIN_WALLPAPER`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/tessellations.ts)
(no pattern). List them with the host's own in a
[`WallpaperProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/WallpaperProvider.tsx),
and render
[`DesktopWallpaper`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/DesktopWallpaper.tsx)
as the first child of the desktop surface, before
[`DesktopIcons`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/desktop/DesktopIcons.tsx):

```tsx
const BRICKS: WallpaperDefinition<"bricks"> = {
  id: "bricks",
  label: "Bricks",
  tile: {
    height: 24,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24">…</svg>`,
    width: 48,
  },
};
const WALLPAPERS = [BRICKS, HONEYCOMB_WALLPAPER, PLAIN_WALLPAPER];

<WallpaperProvider
  defaultWallpaper="bricks"
  storageKey="notes.wallpaper"
  wallpapers={WALLPAPERS}
>
  <div style={{ position: "relative", isolation: "isolate", height: "100%" }}>
    <DesktopWallpaper />
    <DesktopIcons appIds={APP_IDS} />
    {windows}
  </div>
</WallpaperProvider>;
```

The wallpaper paints on a layer below everything on the surface, including
content laid out in flow, so the surface must be a stacking context: give it
`isolation: isolate` beside its `position`. The wallpaper takes no pointer
input, so a right-click on it reaches the surface, where a host opens its
desktop menu. The choice persists under
`storageKey` like a theme's;
[`useWallpaper`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/WallpaperProvider.tsx)
and
[`useOptionalWallpaper`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/wallpaper/WallpaperProvider.tsx)
read and set it. `DesktopWallpaper` paints its `wallpaper` prop instead when
given one, and nothing without a provider.

[`DisplayProperties`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/display/DisplayProperties.tsx)
is the content of a host's Display Properties mini-app: a Background section
listing the provider's wallpapers as previews, a Theme section listing the theme
provider's themes, and a System Tray section with a switch per tray app (see
[System tray](#system-tray)). Each choice applies at once; a section whose
provider is missing, a theme list of one, or a tray without apps is left out.
Both Tearleads and a2f0.net open it from their desktop's context menu.

## System tray

A host's tray apps are the small controls in its taskbar's corner, such as
`ThemeSwitch` or a sync status button. A
[`SystemTrayDefinition`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/systemTrayDefinition.ts)
lists them as `{ title, icon?, component, defaultEnabled? }` by id, with their
order. Set `defaultEnabled: false` for an opt-in app. Other apps start on.
[`SystemTrayProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/SystemTrayProvider.tsx)
persists the user’s visibility choices under `storageKey`. Render
[`SystemTray`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/SystemTray.tsx)
in the taskbar's corner:

```tsx
const TRAY: SystemTrayDefinition<"layout" | "theme"> = {
  apps: {
    layout: { component: LayoutSwitch, icon: AppWindowIcon, title: "Layout" },
    theme: { component: ThemeSwitch, icon: ThemeInvertIcon, title: "Theme" },
  },
  order: ["layout", "theme"],
};

<SystemTrayProvider definition={TRAY} storageKey="notes.tray.disabled">
  <Desktop />
  <footer className="taskbar">
    <StartMenu items={START_ITEMS} />
    <SystemTray menuItems={[openDisplayProperties]} />
  </footer>
</SystemTrayProvider>;
```

`SystemTray` shows the apps left on, in order, and renders nothing without a
provider. An app may render nothing where it does not apply, and takes no
room then. Right-clicking an app, pressing the context-menu key on it, or
holding a finger on it opens its menu: "Disable" with the app's title, then
the `menuItems` the host passes as `{ id, label, icon?, onSelect }`, such as
one that opens Display Properties, where every app has a switch to turn it
back on.
[`useSystemTray`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/SystemTrayProvider.tsx)
and
[`useOptionalSystemTray`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tray/SystemTrayProvider.tsx)
read the definition and each app's state and turn apps on and off. Define the
definition once, outside render, and mount one provider above every taskbar that
shares the choice.

## Keyboard shortcuts

[`KeyboardShortcutsButton`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/KeyboardShortcutsButton.tsx)
is a ready-made system-tray control that opens a popover listing the keyboard
shortcuts available in the current layout mode (`windowed` or `routed`). It
includes `@tearleads/windowing`'s built-in pane navigation and chrome shortcuts
([`WINDOWING_KEYBOARD_SHORTCUTS`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/keyboardShortcuts.ts))
by default, prepends the active mini-app's `keyboardShortcuts` (from
`MiniAppDefinition`), and renders any host sections supplied by the nearest
[`KeyboardShortcutsProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/KeyboardShortcutsProvider.tsx):

```tsx
const SHORTCUTS: KeyboardShortcutsDefinition = {
  sections: [
    {
      id: "lists",
      shortcuts: [
        {
          chords: [["ArrowUp"], ["ArrowDown"]],
          description: "Move between rows",
          id: "rows",
        },
      ],
      title: "Lists",
    },
  ],
};

<KeyboardShortcutsProvider definition={SHORTCUTS}>
  <Desktop />
  <footer className="taskbar">
    <SystemTray />
  </footer>
</KeyboardShortcutsProvider>;
```

Outside text inputs, open menus, and the screensaver, pressing `?` (configurable
via `shortcutKey`, or `null` to disable) toggles the popover and restores focus
on `Escape`. Use
[`KeyboardShortcutsPanel`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/KeyboardShortcutsPanel.tsx)
directly to render the same resolved sections inside a custom dialog or help
window.

## Styles

Each component imports its own stylesheet, so a bundler that handles CSS imports
picks them up. Stylesheets are also exported by path (for example
`@tearleads/windowing/window/WindowTitleBar.css`) for surfaces that reuse the
chrome's look without rendering a window.

The stylesheets read design tokens (colors, spacing, radii, shadows, and the
`--window-bar-*` and `--tearleads-window-titlebar-*` chrome tokens). The package
entry imports [`tokens.css`][tokens], which defines every one of them under
`:where(:root)`, so a page that defines none still renders a complete light
window. That rule has zero specificity: any `:root` rule, theme, or scoped block
the host writes overrides it. Tearleads overrides them with its own themes in
[`packages/ui/src/styles.css`][ui-styles] and
[`packages/app/src/shell/layout/AppChrome.css`][app-chrome].
The routed shell also reads the screen's safe areas (`--safe-area-*`) and, under
`:root[data-navigation-mode="routed"]`, a 44px `--control-height` and 24px
`--control-icon-size`, which [`tokens.css`][tokens] defines the same way. Menus
and `DisplayProperties`' app switches size their rows and glyphs from the same
two tokens, so they match a host's list rows that read them. In a window the
defaults are 28px (or `2rem`, when that is larger) and 18px. The title bar's and
toolbar's square buttons take their side from `--window-control-size`, 28px.

Several defaults derive from `--color-dark`, the foreground: the window edge
(`--border-strong-color`), the hover and selection chip (`--emphasis-surface`
and `--emphasis-text`), and `--color-hairline`. A dark theme that sets only the
`--color-*` primitives gets near-white edges and chips, so set these too, as
Tearleads' dark theme does.

The window, menus, and routed shell draw thin scrollbars in `--scrollbar-thumb`
over `--scrollbar-track`. [`tokens.css`][tokens] leaves both unset, so the thumb
falls back to `--color-dark` at 32%, mixed on each surface so it follows the theme
there, including a scoped one, and the track to transparent. They use the
standard `scrollbar-width` and
`scrollbar-color` properties, which Firefox, Chromium 121, and Safari 26.2
read; older Safari keeps its own scrollbars. Content in a window or the shell
scrolls the same way: `scrollbar-color` inherits from the surface, and
`scrollbar-width` is set on every element in it. Both rules have zero
specificity, so any host rule wins.

The window paints its background, behind its body and sidebar, with
`--window-background`. [`tokens.css`][tokens] leaves it unset, so it falls back
to `--color-light` wherever that is set, including a scoped theme. Content sets
its own window's background with
[`useWindowBackground`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/CurrentWindowContext.tsx),
while it is mounted; `undefined` keeps the default. A document viewer can use it
to set its page apart from the window around it:

```tsx
useWindowBackground(`color-mix(in srgb, ${foreground} 10%, ${page})`);
```

The window rounds its corners but does not clip its content, since its resize
handles and menus reach past its edges. While no visible status bar sits below
it, the window body rounds its own bottom corners to the window's inner radius
and clips its content there, so content painted edge to edge stays inside the
border.

Windows and menus lay out `border-box`, the box model their sizes assume. Since
`box-sizing` does not inherit, a zero-specificity rule sets it on the window or
menu and everything inside, including window content; any host rule overrides
it.

[tokens]: https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/tokens.css
[host-profile]: https://github.com/a2f0/tearleads/blob/main/packages/app/src/host/AppHostConfig.ts
[ui-styles]: https://github.com/a2f0/tearleads/blob/main/packages/ui/src/styles.css
[app-chrome]: https://github.com/a2f0/tearleads/blob/main/packages/app/src/shell/layout/AppChrome.css
