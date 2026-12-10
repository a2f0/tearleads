import type { WindowingIcon } from "../icons/windowingIcon";
import type { NavigationMode } from "../launcher/navigationMode";

/**
 * One key combination pressed together (for example `["Alt", "ArrowLeft"]`),
 * or a single key / descriptive hint (for example `["F6"]` or `["Arrows"]`).
 */
export type KeyboardShortcutChord = ReadonlyArray<string>;

/** One keyboard shortcut entry displayed in the shortcuts view. */
export interface KeyboardShortcutEntry {
  /**
   * One or more alternative chords for the same action, such as
   * `[["Shift", "F10"], ["Alt", "Enter"], ["ContextMenu"]]`.
   */
  readonly chords: ReadonlyArray<KeyboardShortcutChord>;
  /** Short, user-facing description of what the shortcut does. */
  readonly description: string;
  /** Stable identifier within its section. */
  readonly id: string;
  /**
   * Limit this entry to specific navigation modes (e.g. `["windowed"]` for
   * desktop-only shortcuts). Omit to show in both modes.
   */
  readonly modes?: ReadonlyArray<NavigationMode> | undefined;
}

/** A titled group of keyboard shortcuts. */
export interface KeyboardShortcutSection {
  /** Optional short label beside the heading (such as `"Current app"`). */
  readonly badge?: string | undefined;
  /** Optional icon drawn beside the section heading. */
  readonly icon?: WindowingIcon | undefined;
  /** Stable identifier for the section. */
  readonly id: string;
  /**
   * Limit this section to specific navigation modes. Omit to show in both
   * modes.
   */
  readonly modes?: ReadonlyArray<NavigationMode> | undefined;
  /** Shortcuts in display order. */
  readonly shortcuts: ReadonlyArray<KeyboardShortcutEntry>;
  /** Section heading shown to the user. */
  readonly title: string;
}

/**
 * A host's keyboard shortcuts configuration: the sections shared across the
 * application, optionally paired with `@tearleads/windowing`'s built-in
 * navigation and chrome shortcuts.
 */
export interface KeyboardShortcutsDefinition {
  /**
   * Whether to include `@tearleads/windowing`'s built-in pane navigation and
   * chrome shortcuts. Defaults to `true`.
   */
  readonly includeWindowingDefaults?: boolean | undefined;
  /** Host-supplied sections shown in order. */
  readonly sections: ReadonlyArray<KeyboardShortcutSection>;
}

/** Display and accessible labels for one keycap or descriptive hint in a chord. */
export interface KeyboardShortcutKeyDisplay {
  readonly accessibleLabel?: string | undefined;
  readonly kind: "hint" | "key";
  readonly label: string;
}

const KEY_DISPLAY_MAP: Readonly<Record<string, KeyboardShortcutKeyDisplay>> = {
  " ": { kind: "key", label: "Space" },
  ArrowDown: { accessibleLabel: "Down arrow", kind: "key", label: "↓" },
  ArrowLeft: { accessibleLabel: "Left arrow", kind: "key", label: "←" },
  ArrowRight: { accessibleLabel: "Right arrow", kind: "key", label: "→" },
  Arrows: { kind: "hint", label: "Arrow keys" },
  ArrowUp: { accessibleLabel: "Up arrow", kind: "key", label: "↑" },
  ContextMenu: {
    accessibleLabel: "Context menu key",
    kind: "key",
    label: "Menu",
  },
  Escape: { accessibleLabel: "Escape", kind: "key", label: "Esc" },
  PageDown: { accessibleLabel: "Page Down", kind: "key", label: "PgDn" },
  PageUp: { accessibleLabel: "Page Up", kind: "key", label: "PgUp" },
  Space: { kind: "key", label: "Space" },
  Type: { kind: "hint", label: "Type to filter" },
};

/** Maps a canonical key name (such as `"ArrowLeft"` or `"Escape"`) to its keycap or hint label. */
export function formatKeyboardShortcutKey(
  key: string,
): KeyboardShortcutKeyDisplay {
  return KEY_DISPLAY_MAP[key] ?? { kind: "key", label: key };
}

/** Built-in `@tearleads/windowing` pane and focus-navigation shortcuts. */
export const WINDOWING_PANE_SHORTCUT_SECTION: KeyboardShortcutSection = {
  id: "windowing-panes",
  shortcuts: [
    {
      chords: [["Tab"], ["Shift", "Tab"]],
      description: "Move between sidebar and content",
      id: "pane-tab-windowed",
      modes: ["windowed"],
    },
    {
      chords: [["Tab"], ["Shift", "Tab"]],
      description: "Toggle between pinned left drawer and content",
      id: "pane-tab-routed",
      modes: ["routed"],
    },
    {
      chords: [["F6"], ["Shift", "F6"]],
      description: "Cycle panes from anywhere, including text fields",
      id: "pane-cycle",
    },
    {
      chords: [["Alt", "ArrowLeft"]],
      description: "Go back",
      id: "pane-back-windowed",
      modes: ["windowed"],
    },
    {
      chords: [
        ["Alt", "ArrowLeft"],
        ["Alt", "ArrowRight"],
      ],
      description: "Go back or forward",
      id: "pane-history-routed",
      modes: ["routed"],
    },
    {
      chords: [["Alt", "ArrowUp"]],
      description: "Jump to header controls (Esc or Alt+↓ returns)",
      id: "pane-header-controls",
    },
    {
      chords: [
        ["Alt", "Shift", "ArrowLeft"],
        ["Alt", "Shift", "ArrowRight"],
      ],
      description: "Focus sidebar resize handle (arrows resize, Esc returns)",
      id: "pane-sidebar-resize",
    },
  ],
  title: "Panes & Navigation",
};

/** Built-in `@tearleads/windowing` chrome, menu, and launcher shortcuts. */
export const WINDOWING_CHROME_SHORTCUT_SECTION: KeyboardShortcutSection = {
  id: "windowing-chrome",
  shortcuts: [
    {
      chords: [["ArrowLeft"], ["ArrowRight"], ["Home"], ["End"]],
      description: "Move across menu bar and toolbar buttons",
      id: "chrome-toolbar",
    },
    {
      chords: [["ArrowUp"], ["ArrowDown"], ["Home"], ["End"]],
      description: "Move through open menus",
      id: "chrome-menus",
    },
    {
      chords: [["Shift", "F10"], ["Alt", "Enter"], ["ContextMenu"]],
      description: "Open context menu for the focused item",
      id: "chrome-context-menu",
    },
    {
      chords: [["Escape"]],
      description: "Close menus, popovers, or overlays",
      id: "chrome-escape",
    },
    {
      chords: [["Arrows"], ["Enter"], ["Escape"]],
      description: "Move or resize window after choosing it in View",
      id: "chrome-window-geometry",
      modes: ["windowed"],
    },
    {
      chords: [["Arrows"], ["Enter"]],
      description: "Select and open desktop icons",
      id: "chrome-desktop-icons",
      modes: ["windowed"],
    },
    {
      chords: [["Arrows"], ["Enter"]],
      description: "Move through launcher apps and open",
      id: "chrome-routed-launcher",
      modes: ["routed"],
    },
  ],
  title: "Chrome & Menus",
};

/** All built-in `@tearleads/windowing` shortcut sections, in display order. */
export const WINDOWING_KEYBOARD_SHORTCUTS: ReadonlyArray<KeyboardShortcutSection> =
  [WINDOWING_PANE_SHORTCUT_SECTION, WINDOWING_CHROME_SHORTCUT_SECTION];

/** Active mini-app metadata used to prepend an app-specific shortcuts section. */
export interface ActiveKeyboardShortcutsApp {
  readonly icon?: WindowingIcon | undefined;
  readonly id: string;
  readonly shortcuts?: ReadonlyArray<KeyboardShortcutEntry> | undefined;
  readonly title: string;
}

function matchesNavigationMode(
  modes: ReadonlyArray<NavigationMode> | undefined,
  mode: NavigationMode | undefined,
): boolean {
  return modes === undefined || (mode !== undefined && modes.includes(mode));
}

function filterShortcutEntries(
  entries: ReadonlyArray<KeyboardShortcutEntry>,
  mode: NavigationMode | undefined,
): ReadonlyArray<KeyboardShortcutEntry> {
  return entries.filter((entry) => matchesNavigationMode(entry.modes, mode));
}

function filterShortcutSections(
  sections: ReadonlyArray<KeyboardShortcutSection>,
  mode: NavigationMode | undefined,
): KeyboardShortcutSection[] {
  const result: KeyboardShortcutSection[] = [];
  for (const section of sections) {
    if (!matchesNavigationMode(section.modes, mode)) {
      continue;
    }
    const shortcuts = filterShortcutEntries(section.shortcuts, mode);
    if (shortcuts.length === 0) {
      continue;
    }
    result.push({ ...section, shortcuts });
  }
  return result;
}

/**
 * Resolves the keyboard shortcut sections to show for the active mini-app,
 * host definition, and navigation mode. Empty sections are omitted.
 */
export function resolveKeyboardShortcutSections(options: {
  readonly activeApp?: ActiveKeyboardShortcutsApp | null | undefined;
  readonly definition?: KeyboardShortcutsDefinition | null | undefined;
  readonly mode?: NavigationMode | undefined;
}): ReadonlyArray<KeyboardShortcutSection> {
  const { activeApp, definition, mode } = options;
  const resolved: KeyboardShortcutSection[] = [];

  if (activeApp?.shortcuts && activeApp.shortcuts.length > 0) {
    const appShortcuts = filterShortcutEntries(activeApp.shortcuts, mode);
    if (appShortcuts.length > 0) {
      resolved.push({
        badge: "Current app",
        icon: activeApp.icon,
        id: `active-app:${activeApp.id}`,
        shortcuts: appShortcuts,
        title: activeApp.title,
      });
    }
  }

  if (definition?.includeWindowingDefaults !== false) {
    resolved.push(
      ...filterShortcutSections(WINDOWING_KEYBOARD_SHORTCUTS, mode),
    );
  }

  if (definition?.sections && definition.sections.length > 0) {
    resolved.push(...filterShortcutSections(definition.sections, mode));
  }

  return resolved;
}
