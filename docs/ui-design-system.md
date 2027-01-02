# UI design system

Conventions that keep the app's chrome consistent across web (desktop browser),
iPad, and phone. Full paths are relative to the repository root; short paths
such as [`shell/`](../packages/app/src/shell/) and
[`components/`](../packages/app/src/components/) are relative to
[`packages/app/src`](../packages/app/src/).

## Two shells, three tiers

The app renders one React tree with two interchangeable shells, selected by
`@tearleads/windowing`'s navigation mode
([`packages/windowing/src/launcher/navigationMode.ts`](../packages/windowing/src/launcher/navigationMode.ts))
from the host profile's `preferredNavigationMode`:

- **windowed** — the desktop window-manager UI (`@tearleads/windowing`,
  [`shell/pane/`](../packages/app/src/shell/pane/)). Available through the
  lower-right layout switch.
- **routed** — the single-pane UI: `@tearleads/windowing`'s routed shell
  ([`packages/windowing/src/routed/`](../packages/windowing/src/routed/))
  dressed with the app's chrome in
  [`shell/layout/routed/AppRoutedPane.tsx`](../packages/app/src/shell/layout/routed/AppRoutedPane.tsx).
  The default on desktop, iPad, and phone. The two-peer demo opens in it too:
  a side-by-side tablet layout (each peer using the bottom launcher) at or
  above 1024px, or a single routed pane with a Peer 1 / Peer 2 taskbar switcher
  below 1024px. On desktop the layout switch shows both peers in windows.

Inside the routed shell there are two tiers, split at 760px:

- **mobile** (< 760px) — top app bar, bottom taskbar, slide-in per-app sidebar
  drawer, bottom-sheet app launcher.
- **tablet** (>= 760px) — an app bar and taskbar with a launcher that opens in
  the left rail by default. The app bar control can move that launcher to a
  bottom sheet, freeing the rail's width for content.

The tablet breakpoint lives in
[`packages/windowing/src/launcher/breakpoints.ts`](../packages/windowing/src/launcher/breakpoints.ts)
(`ROUTED_TABLET_BREAKPOINT_PX = 760`). CSS cannot read TS constants, so
[`RoutedPane.css`](../packages/windowing/src/routed/RoutedPane.css) mirrors the
760px line in a media query;
[`packages/windowing/src/routed/breakpoints.test.ts`](../packages/windowing/src/routed/breakpoints.test.ts)
fails if the two drift.

Switching shells never remounts the runtime-owning subtrees (see the comment in
[`shell/layout/Layout.tsx`](../packages/app/src/shell/layout/Layout.tsx)). Users
can also switch shells via the taskbar/footer control or the Layout choice in
Settings > General (Windowed or iPad / mobile); both record one choice with
[`NavigationModeOverrideProvider`](../packages/windowing/src/launcher/NavigationModeOverrideProvider.tsx),
and neither appears in the native Capacitor app. The choice survives reloads; a
saved windowed choice yields to routed mode on narrow or touch screens.

## Touch sizing keys off an attribute, not a media query

[`Layout`](../packages/app/src/shell/layout/Layout.tsx) stamps
`<html data-navigation-mode="routed">` whenever the routed shell is active
([`useNavigationModeDocumentAttribute`](../packages/windowing/src/launcher/useNavigationModeDocumentAttribute.ts)
from `@tearleads/windowing`). All touch sizing keys off that attribute —
deliberately NOT `@media (pointer: coarse)`, because an iPad with a mouse
reports a fine pointer but still renders the touch shell. The routed shell is
also the desktop default, so mouse users get these sizes until they choose
windowed mode. Stamping the root element also lets portaled menus and modals
inherit the sizing.

Three Apple HIG rules drive the values (see the comment block in
[`packages/ui/src/styles.routed.css`](../packages/ui/src/styles.routed.css),
which holds every routed-mode override):

1. **44px minimum hit target.** `--control-height` resolves to `2.75rem` under
   `data-navigation-mode="routed"` (28px in a window; see
   [Icon-only buttons](#icon-only-buttons)). Every control primitive keys its
   min-height/size off this token, so components using the shared primitives meet
   the floor automatically. Virtualized rows go through
   [`navigation/useTouchRowHeight.ts`](../packages/app/src/navigation/useTouchRowHeight.ts)
   (`TOUCH_ROW_HEIGHT = 44`), which drives both the virtualization math and the
   rendered row height so they cannot desync.
2. **16px native inputs.** `input`/`select`/`textarea` render at
   `max(16px, 1em)` in routed mode so iOS Safari does not auto-zoom the
   viewport on focus.
3. **Readable body text.** The type ramp is re-anchored so body text meets the
   same 16px floor and keeps pace with the enlarged touch chrome.

## Safe areas

All builds opt into `viewport-fit=cover`
([`packages/app-capacitor/index.html`](../packages/app-capacitor/index.html),
[`packages/app-web/src/index.html`](../packages/app-web/src/index.html)), so the
app paints edge-to-edge on notched devices and must pad by the cutout insets.
The insets are tokenized in
[`packages/ui/src/styles.css`](../packages/ui/src/styles.css)
(`--safe-area-top/right/bottom/left`, wrapping `env(safe-area-inset-*)`; 0
everywhere else). Policy: **the chrome element that touches a screen edge
absorbs that edge's inset**:

- top — the frame header (`.tearleads-header`);
- bottom — the routed taskbar and bottom sheet
  ([`RoutedPane.css`](../packages/windowing/src/routed/RoutedPane.css)), and the
  frame footer when present;
- left — the tablet nav rail in side mode; the app bar, taskbar, main content,
  and sidebar drawer in tablet bottom mode or on mobile;
- right — the app bar, taskbar, and main content.

Vertical sizing uses `100dvh` (with a `100vh` fallback) so iOS Safari's
collapsing toolbars never hide the bottom taskbar.

On native,
[`packages/app-capacitor/src/device/statusBar.ts`](../packages/app-capacitor/src/device/statusBar.ts)
syncs the status-bar style with the theme: it keys the icon style off `<html
data-theme-scheme>` (dark icons over a light theme, light icons over a dark
one), and Android additionally paints the bar with the resolved `--color-muted`
app-bar color, so every theme matches without being listed there.

## Tokens and theming

[`packages/ui/src/styles.css`](../packages/ui/src/styles.css) is the single
token sheet: color roles (`--color-*`, `--emphasis-*`, `--tearleads-*` chrome
bands), typography scale, spacing scale (`--space-2xs` through `--space-md`),
control sizing (`--control-height`, `--control-padding-*`, `--form-measure`),
row-height rhythm, borders (`--border`, `--border-strong`), opacity scale,
overlays, and motion. Rules:

- No raw hex colors, no magic pixel values in feature CSS — always the tokens.
  (The only sanctioned literals are structural one-offs like resize-handle hit
  zones, each with a comment.)
- Themes override only the color tokens, under `:root[data-theme="<id>"]`. The
  registry is
  [`packages/app/src/theme/themes.ts`](../packages/app/src/theme/themes.ts)
  (Dark, Light, and Dusk, in switcher cycle order; Dusk's block lives in the
  companion [`styles.dusk.css`](../packages/ui/src/styles.dusk.css)), which each
  host profile offers. Each theme also declares a calendar palette in
  [`styles.calendar.css`](../packages/ui/src/styles.calendar.css): eight event
  fills plus the text color set on them, at 4.5:1 or better. The windowing
  package's
  [`ThemeProvider`](../packages/windowing/src/theme/ThemeProvider.tsx) stamps
  `<html data-theme>` and `<html data-theme-scheme>` (`light` | `dark`). A rule
  that only cares whether surfaces are dark keys off the scheme, never a theme
  id. The scheme also sets `color-scheme`, at attribute specificity in the
  windowing package's [`tokens.css`](../packages/windowing/src/tokens.css), so a
  third-party `:root { color-scheme: light dark }` (pdf.js ships one) cannot
  draw native controls dark under a light theme on a dark-mode OS. Structural
  tokens are theme-independent by design. Dusk uses slate-blue surfaces, ivory
  text, and muted blue emphasis; it has no decorative text effects.
- Each component ships a sibling `.css` file imported by its `.tsx`; class names
  are composed with `classNames` from
  [`components/shared/classNames`](../packages/app/src/components/shared/classNames.ts).

Honeycomb is the default desktop wallpaper. Settings changes the
app-wide wallpaper choice; saved choices, including None, survive reloads and
take precedence over the default.

App-specific chrome refinements live in
[`shell/layout/AppChrome.css`](../packages/app/src/shell/layout/AppChrome.css),
scoped to the navigation attribute on the root so portaled menus inherit them
without changing website chrome. The `--app-*` tokens define control/surface
radii, hover fill, control borders, and overlay/window shadows. Table rules and
shell separators use hairlines without weakening the borders of other controls.
Keyboard focus uses an inset ring so scrolling toolbars do not clip it, and
reduced-motion preferences disable chrome transitions, including the launcher.
A text editor that fills its pane, such as the note body, renders through
[`MiniAppEditor`](../packages/app/src/components/mini-app/controls/MiniAppFormControls.tsx),
which draws that ring in `--app-editor-focus-ring`: a theme-derived tone at the
3:1 non-text contrast floor rather than the text color, so the frame stays
visible without glaring while the user types.

Floating windows have named, 28px minimum title-bar controls and truncate long
titles before the control cluster. The taskbar marks the frontmost visible
window with a filled, underlined chip. Shared popover menus focus the first
enabled action, support arrow keys and Home/End, and restore focus on Escape or
selection. Tab dismisses the menu and continues from its trigger.
Portaled comboboxes opt out of menu keyboard handling; their existing
`aria-activedescendant` controller keeps focus on the trigger.
Title bars deliberately grow to fit their interactive controls; informational
status bars retain the compact bar height and follow the window's bottom corners.

## Form measure

Text-entry controls are capped, content is not. A field stretched across a
maximized desktop window or an iPad reads as a long empty rule and strands a
left-aligned label a screen away from the caret, so `--form-measure` (34rem)
caps a column of entry controls.

- `.mini-app-field` carries the cap, so every
  [`MiniAppField`](../packages/app/src/components/mini-app/controls/MiniAppFormControls.tsx),
  including any new form, gets it without opting in. The cap sits on the field,
  not the control, so the label and any trailing affordance (clipboard button)
  stay grouped with the input. `.mini-app-toolbar`'s inputs and selects still
  grow into their slack but stop at the same measure.
- A surface that **groups** fields caps the group too (`.backup-restore-main`,
  `.identity-manager-pin-forms`, `.identity-manager-recovery-key-form`,
  `.contact-document-fields`, `.contacts-detail-panel`). Otherwise the panel
  border and section heading keep spanning the whole viewport around a column
  of measure-width inputs, which reads worse than stretched fields. It also
  catches the read-mode rows that `MiniAppField` never wraps — a contact's value
  and its clipboard button are only adjacent if their row is capped. A tab strip
  is the exception: it is chrome, so it spans the surface in every tier (see
  [Tab strips](#tab-strips)) while the column below it keeps the measure.
- **The mobile tier opts out.**
  [`RoutedPane.css`](../packages/windowing/src/routed/RoutedPane.css)
  re-declares `--form-measure: 100%` under `.routed-pane--mobile`, so nothing in
  that shell is capped below 760px. The tier is single-column and deliberately
  edge-to-edge, and it runs to 759px, well past 34rem, so a cap there would
  leave the pane empty beside the column
  ([`e2e/form-measure.spec.ts`](../packages/app-web/e2e/form-measure.spec.ts)
  asserts this). Override the token, never the individual rules: `100%` and
  not `none` because consumers also read it inside `min()`, where a keyword
  invalidates the whole declaration. The release covers the shell subtree, so
  portaled menus and modals keep the cap on this tier: a modal portaled to the
  body centers its content in a 34rem column there instead of spanning the
  pane.
- 34rem matches the windowed `min-width` floors those apps already declare, so a
  form fills its narrowest window exactly and simply stops growing past it.
- The unit is deliberately `rem`, and `rem` is **not** the same pixel value in
  both shells: the windowed layout inherits the monospace default-fixed-font
  quirk (`1rem` ≈ 13px), while the routed tier anchors `font-size: 16px` (see
  the block comment in
  [`styles.routed.css`](../packages/ui/src/styles.routed.css)). The cap lands at
  ~442px windowed and 544px routed: the same *character* count, which is what a
  measure should hold constant in a monospace UI. Do not "fix" this by switching
  to `px`.
- Form columns stay **left-aligned**; the slack goes to the right. A modal is
  the exception: it takes over its region (see [Modals](#modals)), so nothing
  sits beside its column, and it centers the column instead. Do not cap
  what wants the width — tables, virtualized lists, document editors
  ([`NoteDocument`](../packages/app/src/document-types/note/NoteDocument.tsx),
  [`EnvFile`](../packages/app/src/document-types/env-file/EnvFile.tsx),
  [`JsonFileDocument`](../packages/app/src/document-types/json-file/JsonFileDocument.tsx)),
  and media previews.
- Another standard answer is already used where it fits better: reflow into as
  many columns as fit (`.file-document-metadata`,
  `.identity-manager-pin-forms`, `.bundled-icon-picker-grid`, and structured
  document property sheets via
  [`StructuredDocumentFields.css`](../packages/app/src/document-types/shared/structured/StructuredDocumentFields.css)
  and
  [`StructuredDocumentFieldSheet`](../packages/app/src/document-types/shared/structured/StructuredDocumentFieldSheet.tsx);
  see
  [structured property sheets](../packages/app/src/document-types/shared/structured/README.md)
  and
  [`e2e/structured-document-layout.spec.ts`](../packages/app-web/e2e/structured-document-layout.spec.ts)).

## Tab strips

`MiniAppTabList`
([`components/mini-app/layout/MiniAppTabs.tsx`](../packages/app/src/components/mini-app/layout/MiniAppTabs.tsx))
draws every tab strip, and a strip is chrome, not content: in every tier it
spans its surface edge to edge (the phone screen, the tablet pane beside the
rail, or the window's sides) while the panel below keeps the content inset.
The strip's look and its layout rules both live in
[`MiniAppTabs.css`](../packages/app/src/components/mini-app/layout/MiniAppTabs.css);
a surface's own CSS keeps only its layout around the strip and the panel.

- Tabs round their top corners only. Their bottom edge sits on the strip's
  baseline, and the selected tab's panel-colored bottom border opens it into
  the panel below.
- The strip cancels `--mini-app-edge-inset`, which
  [`MiniAppRoot`](../packages/app/src/components/mini-app/layout/MiniAppRoot.tsx)
  publishes as its own padding plus the window body's `--window-content-inset`,
  so one rule holds in a window, a routed pane, and a root with no padding. A
  strip outside any root, as in Settings, cancels only the window's padding.
- Pass `leading` when the strip is the first thing on its surface (Settings,
  System Monitor, the Explorer sections hub). It then also sits flush under the
  app bar or window toolbar. A strip below a heading, as in Get Info or
  Backup/Restore, keeps its place in the flow.
- A negative margin cannot escape a scrollport, so a scrolling panel that holds
  a strip, or a list running to the edges, takes over the inset as padding.
  `MiniAppPanel scroll` gets this automatically; any other scroll container
  that holds one, such as Org Manager's main region, adds the
  `mini-app-edge-scrollport` class. A strip nested inside further inline
  padding, such as a framed panel, needs its own rule.
- [`e2e/tab-strip-bleed.spec.ts`](../packages/app-web/e2e/tab-strip-bleed.spec.ts)
  asserts the painted edges in every tier.

## List tables

A list a mini-app shows as a view's content (Explorer's item list and
diagnostics lists, Shared with Me, Org Manager's roster, groups, and grants,
Identity Manager's sessions, Root's section lists) runs to the edges of its
surface the way a tab strip does, through the shared
`mini-app-table-frame--edges` modifier
([`MiniAppTableEdges.css`](../packages/app/src/components/mini-app/tables/MiniAppTableEdges.css)):

- The column headings, the rule above them, and every row's line and highlight
  reach both sides of the window's content pane or the routed pane. The text
  and kebabs keep the content's inset. On a phone the list also takes
  `mini-app-table-frame--bleed`, which sets its text nearer the screen edge.
- A table inside an info or detail view, such as Get Info or a group's links,
  keeps its inset.
- A list with nothing above it in its mini-app, as in Shared with Me, sits
  directly under the app bar or window toolbar. In the routed shell it drops
  its own top rule, because the app bar already draws one.
- A list inside a region that scrolls on its own needs that region to take over
  the inset, as a tab strip does (see the scrollport rule above).
- [`e2e/mini-app-list-edges.spec.ts`](../packages/app-web/e2e/mini-app-list-edges.spec.ts)
  asserts the painted edges in every tier, and
  [`e2e/shared-with-me-table.spec.ts`](../packages/app-web/e2e/shared-with-me-table.spec.ts)
  asserts the flush leading list.

### Resizable columns

A table with sortable headings (Explorer's item list, Search's results, the
blob list, the tracker index tables) lets its reader drag the edge between two
columns. Pass
[`MiniAppTable`](../packages/app/src/components/mini-app/tables/MiniAppTable.tsx)
the control from
[`useMiniAppColumnWidths(storageKey)`](../packages/app/src/components/mini-app/tables/MiniAppColumnWidths.ts)
as `columnWidths`, and give each resizable column a `resizeLabel`
([`MiniAppColumnResize.tsx`](../packages/app/src/components/mini-app/tables/MiniAppColumnResize.tsx)):

- An edge gets a handle when the columns on both sides carry a `resizeLabel`.
  A column sized by its content, such as the kebab column or a thumbnail, takes
  none.
- Dragging an edge trades width between its two columns: the left one grows by
  what the right one gives up, so the edge stays under the pointer and the
  table keeps filling its frame.
- Exactly one column declares no `width` and takes the table's spare room.
  The table needs it to resize at all, and sets its own `min-width` from the
  other columns' widths plus that column's `minWidth`, which is also where a
  drag stops shrinking it.
- A handle is a focusable separator: the arrow keys move it (Shift for larger
  steps, Home and End for the limits), and a double-click gives both columns
  back their declared widths.
- Cells cut their text short instead of wrapping, so a narrowed column cannot
  change the row pitch a virtualized list is measured by.
- Chosen widths are a device preference in `localStorage`, as column
  visibility is. A folded table has one column, so leave `columnWidths` out.
  They are stored in pixels under one key for every layout, so a width chosen
  in a window also applies in the routed shell, whose larger type may need more
  room; a double-click on the edge returns to the declared width.
- [`e2e/table-column-resize.spec.ts`](../packages/app-web/e2e/table-column-resize.spec.ts)
  measures the drag in the routed pane and in a window.

## Details

What a list, a table, or a document opens to read (a policy, a calendar item, a
blob, a row's fields) is a place, not a modal:

- It opens in the pane its list was in, beside the sidebar on a tablet and in a
  window, and never over the whole app.
- It has a route that names it by a stable id, so a reload, a link, and Back all
  work. Opening it adds a step to Back; switching a tab, or closing it, replaces
  the step it is on.
- Focus goes to its title when it was opened from its row, and back to the row
  afterwards.

[`chromeOwnsRouteBackedDetailBack`](../packages/app/src/navigation/routeBackedDetailBack.ts)
says when a detail offers a Back of its own. A document's rows open through
[`DocumentRowPlace`](../packages/app/src/document-types/shared/DocumentRowPlace.tsx),
which keeps the document mounted behind its detail. A short task with unsaved
input, and a confirmation, are [modals](#modals).

## Modals

A modal takes over the region it blocks instead of floating a small card over
it. Every confirmation and prompt renders through the primitives in
[`MiniAppModal.tsx`](../packages/app/src/components/mini-app/overlays/MiniAppModal.tsx):
`MiniAppModalBackdrop`, `MiniAppModalPanel`, and `MiniAppModalForm`, with
`MiniAppModalBusyOverlay` while an action runs. Do not hand-roll a backdrop or
re-declare a panel's size in feature CSS.

- A dialog that offers only Cancel and one action is a
  [`MiniAppFormDialog`](../packages/app/src/components/mini-app/overlays/MiniAppFormDialog.tsx),
  or a `MiniAppConfirmDialog` when one question is all it says. They lock
  Cancel, Escape, and the action while it runs, and focus Cancel first unless
  the dialog has an input to fill in. Only a dialog they cannot express, such
  as one with a spinner in its button, lays out its own form.
- The backdrop paints an opaque surface over its region, and the panel fills
  it. The panel keeps its content in one column at the form measure,
  centered both ways, and scrolls from the title once the content is taller
  than the region. On a phone the column takes the full width.
- `layer` on the backdrop picks the region and its stacking. `section`, the
  default, covers the nearest positioned ancestor: the window's content
  section, which includes the body's padding when the anchor is a mini-app
  root, or the routed main pane. `raised` covers the same region above window
  menus and shell chrome, and so fills a phone's screen. `viewport` covers
  the whole screen, for a dialog portaled to the body.
- There is nothing outside a takeover to tap, so a modal closes through its
  own Cancel or Close button.
- `floating` on both the backdrop and the panel keeps the dimmed backdrop
  and framed panel for a viewer that sizes its own frame. Only the note
  attachment preview uses it.
- Set a runtime value in modal copy (the phrase a confirmation asks the user
  to type, or the name of what the action changes) in
  [`MiniAppModalHighlight`](../packages/app/src/components/mini-app/overlays/MiniAppModal.tsx),
  not `<strong>`: `:root` sets `font-synthesis: none`, so weight alone renders
  as regular text wherever the monospace face ships no bold, as on Android.
- [`e2e/modal-takeover.spec.ts`](../packages/app-web/e2e/modal-takeover.spec.ts)
  asserts the region each layer fills, the centered column, and the scroll
  from the title.

## Icon-only buttons

A button that draws only an icon is one size everywhere:

| Layout | Button | Icon |
| --- | --- | --- |
| Windowed | 28px square | 18px |
| Routed (touch) | 44px square | 24px |

One rule sets both, `.icon-button` in
[`packages/ui/src/styles.icon-button.css`](../packages/ui/src/styles.icon-button.css),
from `--control-height` and `--control-icon-size`. To add one:

- Put `icon-button` on a `MiniAppButton`, or on a plain `<button>` that has
  chrome of its own, and give it an `aria-label`.
- Leave its size alone. The feature class sets color, border, and position; a
  `width`, `height`, or `padding` there has no effect, because `.icon-button`
  outranks it. So does the icon's `size` prop, which should say the windowed 18.
- Draw an icon from
  [`themedIcons`](../packages/app/src/components/icons/themedIcons.ts), never a
  character such as `+`, `×`, or `▶`, which takes its size from the font.
- When the button does not fit, change the layout or leave the button out rather
  than shrinking it. The calendar's month cells have no add button on a phone for
  this reason.
- For the rare button that should stand out, such as a player's Play, set
  `--icon-button-size` to a multiple of `--control-height`.

Never judge these sizes by the `rem` in the source. In a window `1rem` is about
13px, not 16px, so a `1.5rem` button there is 20px wide. Use the two tokens, and
measure the drawn box in both layouts.

`@tearleads/windowing` is published without `@tearleads/ui`, so it sizes its own
buttons to match: `--window-control-size` for the title bar and toolbar, and
`--control-height` in the routed app bar.

Two checks hold this. `bun run lint:icon-buttons`
([`scripts/checks/iconButtons.ts`](../scripts/checks/iconButtons.ts)), in
`check:fast` and the push gate, fails on a `<button>`, `<a>`, or
`MiniAppButton` in [`packages/app/src`](../packages/app/src/) that draws only an
icon without the class, or that draws a character as its icon. It passes a button
whose children the source alone cannot tell, such as `{children}`.
[`e2e/icon-button-sizes.spec.ts`](../packages/app-web/e2e/icon-button-sizes.spec.ts)
covers those: it measures every icon-only button on a set of screens in each
layout.

## Component policy

The de-facto component library is [`packages/app/src/components`](../packages/app/src/components/):

- **Buttons**: use `MiniAppButton`
  ([`components/mini-app/controls/MiniAppButton.tsx`](../packages/app/src/components/mini-app/controls/MiniAppButton.tsx))
  for every content-surface button. It takes a `default`, `danger`, or `ghost`
  variant and the `block` and `withIcon` (icon + label row) props; use
  `MiniAppClipboardButton` for copy affordances. Do not re-declare the button
  recipe in feature CSS; keep a feature class only for layout deltas (width,
  grid placement, media-query behavior) layered on top of the component.
  Exception: window/pane/routed chrome and the `@tearleads/ui` header
  (`.tearleads-action-button`) own their own button chrome deliberately.
- **Icon-only buttons**: give every one the `icon-button` class; see
  [Icon-only buttons](#icon-only-buttons).
- **Action menus**: a set of actions that reads as a menu, one per line, uses
  `MiniAppRowButton` rows in a labelled list instead of framed buttons. Each row
  is a glyph and a short visible label, borderless until hover (the window
  toolbar's highlight), at least the control height, with the glyph at
  `--control-icon-size` and never below 20px. Give each row an accessible name
  that starts with its visible label and adds the context it leaves out. See
  the recovery key actions
  ([`components/identity/recovery-key/RecoveryKeyDisplay.tsx`](../packages/app/src/components/identity/recovery-key/RecoveryKeyDisplay.tsx)).
- **Layout**: `MiniAppRoot` /
  [`MiniAppHeader`](../packages/app/src/components/mini-app/layout/MiniAppHeader.tsx)
  / `MiniAppSection` /
  [`MiniAppPanel`](../packages/app/src/components/mini-app/layout/MiniAppPanel.tsx)
  /
  [`MiniAppSidebar`](../packages/app/src/components/mini-app/layout/MiniAppSidebar.tsx)
  /
  [`MiniAppToolbar`](../packages/app/src/components/mini-app/layout/MiniAppToolbar.tsx)
  ([`components/mini-app/layout/`](../packages/app/src/components/mini-app/layout/)),
  modals via the primitives in [Modals](#modals).
- **Checkboxes**: use `MiniAppCheckbox`
  ([`components/mini-app/controls/MiniAppCheckbox.tsx`](../packages/app/src/components/mini-app/controls/MiniAppCheckbox.tsx))
  with a clickable label. It owns the bordered square, checked fill and
  checkmark, keyboard focus, disabled styling, and native forced-colors
  appearance. Keep feature CSS to label layout; in the routed shell the label
  must provide a `--control-height` minimum tap target. Feature-flag switches
  use the same control with `role="switch"`.
- **Tables, rows, virtual lists**:
  [`components/mini-app/tables/`](../packages/app/src/components/mini-app/tables/),
  [`rows/`](../packages/app/src/components/mini-app/rows/),
  [`virtual/`](../packages/app/src/components/mini-app/virtual/).
- **Import paths**: the canonical barrels are
  [`components/mini-app/MiniAppLayout.tsx`](../packages/app/src/components/mini-app/MiniAppLayout.tsx)
  and
  [`components/mini-app/MiniAppTable.tsx`](../packages/app/src/components/mini-app/MiniAppTable.tsx);
  rows and virtual are imported from their modules directly
  ([`components/mini-app/rows/MiniAppRow`](../packages/app/src/components/mini-app/rows/MiniAppRow.tsx),
  [`components/mini-app/virtual/MiniAppVirtual`](../packages/app/src/components/mini-app/virtual/MiniAppVirtual.tsx)).
  Import `Pane` family components from their
  [`shell/pane/`](../packages/app/src/shell/pane/) subdirectories
  ([`shell/pane/shell/Pane`](../packages/app/src/shell/pane/shell/Pane.tsx),
  etc.).

## Per-app chrome registration

Screens never build their own top bar. Each mini-app registers its toolbar and
Back actions through `@tearleads/windowing`'s window hooks
(`useWindowTitleBarAction`, `useWindowBackAction`, and related hooks in
[`packages/windowing/src/window/WindowMenuContext.tsx`](../packages/windowing/src/window/WindowMenuContext.tsx)),
usually from its `*RoutedChrome.tsx` (such as
[`ExplorerRoutedChrome.tsx`](../packages/app/src/mini-apps/explorer/ExplorerRoutedChrome.tsx)).
BOTH the windowed title bar and the routed app bar read those registrations, so
a screen gets correct chrome in either shell. In-body section headings use
`MiniAppHeader`, which is layered under the shell title by design.
