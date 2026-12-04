# Windows And Chrome

Part of the [@tearleads/windowing](../README.md).

## Geometry and input

Windows move by their title bar and resize by any side or corner with pointer
events, so mouse, touch, and pen all work. The resize targets reach a few
pixels past the window's border, so an edge can be taken from just outside the
window, and a hovered corner lights up over the window's own rounded border.

While a gesture runs the geometry stays local to that window; when it ends, the
window commits its `position` and `size` (surface-relative) to its
[`WindowEntry`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowStateProvider/types.ts).
The first layout commits too, so `position` always reflects where the window
sits. Without `size` a window takes its stylesheet's default size.

To save a layout, read `position` and `size` from
[`useWindowStateData()`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowStateProvider/useWindowStateData.ts).
To restore one, pass them back as `create` options, which take precedence over
`create`'s viewport `x`/`y`. `setGeometry(id, { position, size })` moves or
resizes a window programmatically.

Content with a natural size, such as a document page, passes it in CSS pixels
to
[`useWindowContentSize({ width, height })`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/CurrentWindowContext.tsx)
while it is mounted. Its window then offers **Fit to Content** in the View menu,
which restores the window if maximized and sizes it so the scroll pane's content
area shows that size. The fit measures the chrome as rendered (bars, sidebar,
the pane's padding and scrollbars) and stays within the surface. Content the
surface cannot hold scrolls. The width always leaves room for a vertical
scrollbar, so the content keeps its width even when a status message briefly
takes height from the body. Last, the window moves as far as it must to stay on
the surface. `undefined` withdraws the item.

To open a window already fitted, pass `fitToContent: true` to `create`. The
window fits once, as Fit to Content would, when its content has loaded and
reported its size. Content reports its load by calling
`useCurrentWindow()?.markContentLoaded?.()`, for example once a page has
rendered. A later call does nothing. A window that is maximized when its
content loads, as a host might open it on a narrow screen, stays maximized,
and a window on a hidden surface fits once the surface shows.

To open a window maximized, pass `maximized: true` to `create`. It fills the
surface until the user restores it, and then lays out at its position and
size like any new window.

## Slots

- **`ContentBoundary`** —
  [`Window`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/Window.tsx)
  renders a window's component inside this optional wrapper, which receives the
  `WindowEntry`. Hosts use it to give content app-specific context (a route
  provider, an error boundary) without the window layer knowing about apps.
  [`MiniAppWindow`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/launcher/MiniAppWindow.tsx)
  fills it for launcher apps (see
  [Launching mini-apps](./launcher.md#launching-mini-apps)).
- **`appId`** — an opaque string a host attaches when creating a window. The
  window layer only stores and compares it; the host interprets it.

Windows register their own menu items, title-bar actions, a Back action, a
sidebar, a status bar, a background, and a natural size through the
`useWindow*` hooks, from inside the window's content.

## Status bar

The status bar is the band below the body. Unclaimed, it shows only the
window's brief messages (such as Copied or the keyboard move instructions) and
collapses between them, so an idle window sits flush on the taskbar.

Content claims the bar with
[`useWindowStatusBar(content)`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowStatusBarContext.tsx).
While the caller is mounted the bar stays shown at its fixed one-line height,
even while `content` is `null`, so status that comes and goes, such as a
progress bar, never resizes the body above it. The window's brief messages
follow the claimed content in the same bar. Keep `content` reference-stable, for
example with `useMemo`:

```tsx
const content = useMemo(
  () => (progress === null ? null : <IndexingProgress {...progress} />),
  [progress],
);
useWindowStatusBar(content);
```

The routed shell draws the same claim in a row above its taskbar. The content
renders in the host's chrome, outside the app's `ContentBoundary`, so it must
not read context only the app's content provides. View > Hide Status Bar hides
the claimed content with the band.

A window's bar starts shown. Pass `initialShowStatusBar: false` to `create`,
or set it on a launcher app's `MiniAppDefinition`, to open the window with the
bar hidden until View > Show Status Bar. The routed shell has no such toggle,
so it always shows a claimed bar.

## Toolbar

The toolbar row sits between the menu bar and the body. Content registers icon
buttons in it with
[`useWindowTitleBarAction`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowMenuContext.tsx);
give an action `pressed` to make it a toggle, announced as `aria-pressed` and
drawn pressed while true:

```tsx
const icon = useMemo(() => <HashIcon aria-hidden size={18} />, []);
useWindowTitleBarAction(
  useMemo(
    () => ({ icon, id: "ascii", label: "ASCII", onClick: toggle, pressed }),
    [icon, pressed, toggle],
  ),
);
```

Memoized `buttonProps` forwards `ref`, `aria-expanded`, and `onMouseDown` to
popup triggers. Both toolbars place Refresh last; it also remains in View.
While a
[`useWindowRefreshMenuItem`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/window/WindowMenuContext.tsx)
registration reports `refreshing`, Refresh is disabled, announced as
`aria-busy`, and shows a turning ring instead of its icon. A registration that
also passes `onCancel` keeps the running Refresh reachable but inert to a click:
right-click, the context-menu key, or a touch long press opens a menu offering
Cancel Refresh.
[`useLongPress`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/menu/useLongPress.ts)
is the touch half of that gesture, exported for any element whose
`onContextMenu` opens a menu. It dispatches `contextmenu` on the element holding
its handlers; pass `{ emulateRightClick: true }` to deliver it as a mouse
right-click arrives: a secondary-button `mousedown`, then `contextmenu`, on the
element the finger pressed (or, if a re-render replaced it, the one now under
the finger). Open menus then close as on any press outside them, and a control
inside the wrapper sees the gesture first. The system tray uses it.

Windows with an `appId` reserve the toolbar and offer route-history Back.
With `historyBack={false}`, the row appears when actions register, then stays.

## Icons

Icons are components, from any icon set.
[`MenuItem`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/menu/MenuItem.tsx),
[`StartMenu`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/menu/StartMenu.tsx)
items, and the chrome take a
[`WindowingIcon`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/icons/windowingIcon.ts):
a component that accepts
[`WindowingIconProps`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/icons/windowingIcon.ts)
(`aria-hidden`, `className`, `focusable`, and `size`), as Phosphor and Lucide
icons do. A menu item renders its icon at 16 pixels:

```tsx
import { NotePencilIcon } from "@phosphor-icons/react";

<MenuItem icon={NotePencilIcon} label="Notes" onClick={openNotes} />;
```

Toolbar actions take a rendered `icon` element instead, as shown above.

The chrome draws its own icons from Phosphor, one for each role in
[`WindowingIcons`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/icons/WindowingIcons.tsx):
`back` and `forward` (a window's toolbar and the routed app bar), `moveForward`
and `moveBackward` (the title bar menu), `refresh`, `sidebarToggle`,
`launcherToBottom` and `launcherToSide` (the routed shell), `windowedLayout` and
`routedLayout` (the layout switch), and `keyboardShortcuts` and `close` (the
shortcuts button and panel).
[`WindowingIconsProvider`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/icons/WindowingIcons.tsx)
replaces them for the chrome inside it, so the chrome can follow a host's icon
theme. An icon it leaves out keeps the one from the nearest provider above, or
the default:

```tsx
import { ArrowDown, ArrowUp, ChevronLeft } from "lucide-react";

<WindowingIconsProvider
  icons={{ back: ChevronLeft, moveBackward: ArrowDown, moveForward: ArrowUp }}
>
  <Desktop />
</WindowingIconsProvider>;
```

A component that takes an `icon` prop, such as
[`ThemeSwitch`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/theme/ThemeSwitch.tsx)
or
[`KeyboardShortcutsButton`](https://github.com/a2f0/tearleads/blob/main/packages/windowing/src/keyboard/KeyboardShortcutsButton.tsx),
draws that icon instead of its default.
